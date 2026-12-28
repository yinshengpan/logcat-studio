//! RFC 6455 WebSocket 增量帧窥探器（零侵入透明解析，不篡改转发字节）。
//!
//! 在 `ws://` / `wss://` 双向转发期间，将每个 TCP 读块喂给 [`WsFrameTap::feed`]，
//! 即可还原 Text / Binary / Ping / Pong / Close 帧及方向、载荷预览与 JSON 标记。

use crate::models::ProxyWsFrame;

/// 单帧保留的最大载荷字节数（超出部分仍正确跳过以保持帧同步）。
const MAX_CAPTURED_FRAME_PAYLOAD: usize = 256 * 1024;
/// 内部待解析缓冲最大上限，防恶意畸形流触发内存放大。
const MAX_TAP_BUFFER_BYTES: usize = 512 * 1024;

#[derive(Debug)]
enum TapState {
    Header,
    Payload {
        opcode: u8,
        masked: bool,
        mask: [u8; 4],
        total_len: usize,
        read_so_far: usize,
        captured: Vec<u8>,
        truncated: bool,
    },
}

/// 单个方向（客户端→服务端 或 服务端→客户端）的 WebSocket 帧解析状态机。
pub struct WsFrameTap {
    direction: &'static str,
    buf: Vec<u8>,
    state: TapState,
    last_data_opcode: u8,
}

impl WsFrameTap {
    /// 创建指定方向（`"send"` 或 `"recv"`）的帧解析器。
    pub fn new(direction: &'static str) -> Self {
        Self {
            direction,
            buf: Vec::new(),
            state: TapState::Header,
            last_data_opcode: 0x1,
        }
    }

    /// 喂入新收到的原始网络字节，并在每解析出完整帧时触发 `on_frame`。
    pub fn feed<F>(&mut self, chunk: &[u8], mut on_frame: F)
    where
        F: FnMut(ProxyWsFrame),
    {
        if chunk.is_empty() {
            return;
        }
        let mut cursor = 0usize;

        while cursor < chunk.len()
            || (matches!(self.state, TapState::Header) && self.buf.len() >= 2)
        {
            match &mut self.state {
                TapState::Header => {
                    // RFC 6455 帧头最长 14 字节：仅在不足 14 字节时补足，防止突发小帧使缓冲持续膨胀失步
                    const MAX_WS_HEADER_BYTES: usize = 14;
                    if self.buf.len() < MAX_WS_HEADER_BYTES && cursor < chunk.len() {
                        let take = (chunk.len() - cursor).min(MAX_WS_HEADER_BYTES - self.buf.len());
                        self.buf.extend_from_slice(&chunk[cursor..cursor + take]);
                        cursor += take;
                    } else if self.buf.len() >= MAX_TAP_BUFFER_BYTES {
                        self.buf.clear();
                        return;
                    }
                    if self.buf.len() < 2 {
                        break;
                    }
                    let b0 = self.buf[0];
                    let b1 = self.buf[1];
                    let opcode = b0 & 0x0F;
                    let masked = (b1 & 0x80) != 0;
                    let len7 = (b1 & 0x7F) as u64;

                    let mut need = 2usize;
                    let payload_len: u64 = if len7 == 126 {
                        need += 2;
                        if self.buf.len() < need {
                            if cursor < chunk.len() {
                                continue;
                            }
                            break;
                        }
                        u16::from_be_bytes([self.buf[2], self.buf[3]]) as u64
                    } else if len7 == 127 {
                        need += 8;
                        if self.buf.len() < need {
                            if cursor < chunk.len() {
                                continue;
                            }
                            break;
                        }
                        u64::from_be_bytes(self.buf[2..10].try_into().unwrap_or([0; 8]))
                    } else {
                        len7
                    };

                    let mut mask = [0u8; 4];
                    if masked {
                        need += 4;
                        if self.buf.len() < need {
                            if cursor < chunk.len() {
                                continue;
                            }
                            break;
                        }
                        mask.copy_from_slice(&self.buf[need - 4..need]);
                    }

                    let total_len = payload_len.min(usize::MAX as u64) as usize;
                    let leftover = self.buf.split_off(need);
                    self.buf.clear();

                    if total_len == 0 {
                        let eff_opcode = if opcode == 0x0 {
                            self.last_data_opcode
                        } else {
                            if opcode == 0x1 || opcode == 0x2 {
                                self.last_data_opcode = opcode;
                            }
                            opcode
                        };
                        let frame = build_ws_frame(self.direction, eff_opcode, 0, &[], false);
                        on_frame(frame);
                        self.state = TapState::Header;
                        if !leftover.is_empty() {
                            self.buf = leftover;
                        }
                    } else {
                        let eff_opcode = if opcode == 0x0 {
                            self.last_data_opcode
                        } else {
                            if opcode == 0x1 || opcode == 0x2 {
                                self.last_data_opcode = opcode;
                            }
                            opcode
                        };
                        self.state = TapState::Payload {
                            opcode: eff_opcode,
                            masked,
                            mask,
                            total_len,
                            read_so_far: 0,
                            captured: Vec::with_capacity(total_len.min(MAX_CAPTURED_FRAME_PAYLOAD)),
                            truncated: total_len > MAX_CAPTURED_FRAME_PAYLOAD,
                        };
                        if !leftover.is_empty() {
                            let consumed = self.consume_payload(&leftover, &mut on_frame);
                            if consumed < leftover.len() {
                                // 仍有后续帧字节，回存到 Header buf 等待下轮解析
                                self.buf.extend_from_slice(&leftover[consumed..]);
                            }
                        }
                    }
                }
                TapState::Payload { .. } => {
                    let consumed = self.consume_payload(&chunk[cursor..], &mut on_frame);
                    cursor += consumed;
                }
            }
        }
    }

    /// 消费当前帧有效载荷字节；若整帧完成则发射事件并切回 `Header` 状态，返回已消费字节数。
    fn consume_payload<F>(&mut self, input: &[u8], on_frame: &mut F) -> usize
    where
        F: FnMut(ProxyWsFrame),
    {
        let (take, finished) = match &mut self.state {
            TapState::Payload {
                opcode,
                masked,
                mask,
                total_len,
                read_so_far,
                captured,
                truncated,
            } => {
                let remain = total_len.saturating_sub(*read_so_far);
                let take = remain.min(input.len());
                for (i, &raw) in input[..take].iter().enumerate() {
                    if captured.len() < MAX_CAPTURED_FRAME_PAYLOAD {
                        let byte = if *masked {
                            raw ^ mask[(*read_so_far + i) % 4]
                        } else {
                            raw
                        };
                        captured.push(byte);
                    }
                }
                *read_so_far = read_so_far.saturating_add(take);
                let done = if *read_so_far >= *total_len {
                    let frame =
                        build_ws_frame(self.direction, *opcode, *total_len, captured, *truncated);
                    on_frame(frame);
                    true
                } else {
                    false
                };
                (take, done)
            }
            TapState::Header => (0, false),
        };
        if finished {
            self.state = TapState::Header;
        }
        take
    }
}

/// 将解析完成的原始载荷字节转换为前端可展示的 [`ProxyWsFrame`]。
fn build_ws_frame(
    direction: &'static str,
    opcode: u8,
    size: usize,
    payload: &[u8],
    truncated: bool,
) -> ProxyWsFrame {
    let op_name = match opcode {
        0x0 => "text",
        0x1 => "text",
        0x2 => "binary",
        0x8 => "close",
        0x9 => "ping",
        0xA => "pong",
        _ => "binary",
    };

    let (payload_text, is_json, raw_payload) = match opcode {
        0x0 | 0x1 => {
            let text = String::from_utf8_lossy(payload).into_owned();
            let trimmed = text.trim_start();
            let looks_json = (trimmed.starts_with('{') || trimmed.starts_with('['))
                && serde_json::from_str::<serde_json::Value>(trimmed).is_ok();
            (Some(text), looks_json, None)
        }
        0x8 => {
            if payload.len() >= 2 {
                let code = u16::from_be_bytes([payload[0], payload[1]]);
                let reason = String::from_utf8_lossy(&payload[2..]);
                (
                    Some(format!("code={code} {reason}").trim().to_string()),
                    false,
                    None,
                )
            } else {
                (None, false, None)
            }
        }
        0x9 | 0xA => {
            if payload.is_empty() {
                (None, false, None)
            } else {
                (
                    Some(String::from_utf8_lossy(payload).into_owned()),
                    false,
                    None,
                )
            }
        }
        _ => {
            let hex_len = payload.len().min(256);
            let mut hex = String::new();
            for (i, b) in payload[..hex_len].iter().enumerate() {
                if i > 0 {
                    hex.push(' ');
                }
                hex.push_str(&format!("{b:02x}"));
            }
            if payload.len() > hex_len {
                hex.push_str(" …");
            }
            (Some(hex), false, Some(payload.to_vec()))
        }
    };

    ProxyWsFrame {
        id: 0,
        timestamp_ms: chrono::Utc::now().timestamp_millis(),
        direction: direction.to_string(),
        opcode: op_name.to_string(),
        size,
        payload_text,
        is_json,
        truncated,
        raw_payload,
    }
}
