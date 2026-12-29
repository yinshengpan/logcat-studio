//! 纯 Rust HEVC (H.265) RTP 解包、SPS 位流解析与流式 MP4（`hvc1` + `hvcC`）封装器。
//!
//! 供 Windows / Linux 上的 CoreDevice `displayservice` 屏幕流复用：
//! - [`HevcAuAssembler`] 按 RFC 7798 处理 16 位序号乱序重排、Single NAL、AP（48）与 FU（49）分片重组，
//!   并在 RTP `marker` 置位或 `timestamp` 切换时立即输出完整的 [`HevcAccessUnit`]；
//! - [`parse_hevc_sps`] 解析裁剪后的视频宽高、profile/tier/level 与位深，供 `hvcC` 和 WebCodecs `codec` 复用；
//! - [`HevcMp4Writer`] 边录边写 `mdat` 样本字节，仅在内存保留轻量元数据，封尾时回填 64 位 `mdat` 长度并写入 `moov`。

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;

/// HEVC RTP 媒体时钟频率（90 kHz，RFC 7798）。
pub(crate) const HEVC_TIMESCALE: u32 = 90_000;
/// 单个 MP4 样本允许的最大静态画面持续时间（60s @ 90kHz），保留正常静止时长并防止异常值无限拉长。
const MAX_SAMPLE_DELTA_TICKS: u32 = HEVC_TIMESCALE * 60;
/// 末帧或单帧录制时的默认持续时间（约 1/60s @ 90kHz）。
const DEFAULT_SAMPLE_DELTA_TICKS: u32 = 1_500;
/// 乱序重排缓冲最大包数上限。
const MAX_REORDER_BUFFER: usize = 128;
/// 乱序重排缓冲最大等待时长（避免低帧率静态画面单包丢失时无限停顿）。
const MAX_REORDER_WAIT: std::time::Duration = std::time::Duration::from_millis(120);
/// 单帧重组缓冲区上限（16 MiB，防畸形包引发 OOM）。
const MAX_AU_BYTES: usize = 16 * 1024 * 1024;
/// `mdat` 占位头部固定 16 字节（`size=1` + `b"mdat"` + 64-bit `largesize`）。
const MDAT_HEADER_BYTES: u64 = 16;

const HEVC_NAL_HEADER_LEN: usize = 2;
const NAL_TYPE_IRAP_LOW: u8 = 16;
const NAL_TYPE_IRAP_HIGH: u8 = 23;
const NAL_TYPE_VCL_HIGH: u8 = 31;
const NAL_TYPE_VPS: u8 = 32;
const NAL_TYPE_SPS: u8 = 33;
const NAL_TYPE_PPS: u8 = 34;
const NAL_TYPE_AUD: u8 = 35;
const NAL_TYPE_AP: u8 = 48;
const NAL_TYPE_FU: u8 = 49;

/// 从 HEVC NAL 首字节提取 6 位 NAL 类型。
#[inline]
pub(crate) fn hevc_nal_type(nal_header_byte0: u8) -> u8 {
    (nal_header_byte0 >> 1) & 0x3f
}

/// 判断 NAL 是否为 IRAP 随机接入关键帧（BLA / IDR / CRA）。
#[inline]
pub(crate) fn is_irap_nal(nal_type: u8) -> bool {
    (NAL_TYPE_IRAP_LOW..=NAL_TYPE_IRAP_HIGH).contains(&nal_type)
}

/// 判断 NAL 是否属于 VCL 视频编码层切片。
#[inline]
fn is_vcl_nal(nal_type: u8) -> bool {
    nal_type <= NAL_TYPE_VCL_HIGH
}

/// 从 HEVC SPS 解析出的解码配置与显示尺寸。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HevcSpsInfo {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) coded_width: u32,
    pub(crate) coded_height: u32,
    pub(crate) crop_left: u32,
    pub(crate) crop_top: u32,
    pub(crate) general_profile_space: u8,
    pub(crate) general_tier_flag: u8,
    pub(crate) general_profile_idc: u8,
    pub(crate) general_profile_compatibility_flags: u32,
    pub(crate) general_constraint_indicator_flags: [u8; 6],
    pub(crate) general_level_idc: u8,
    pub(crate) chroma_format_idc: u8,
    pub(crate) bit_depth_luma_minus8: u8,
    pub(crate) bit_depth_chroma_minus8: u8,
    pub(crate) max_sub_layers_minus1: u8,
    pub(crate) temporal_id_nesting_flag: u8,
}

impl HevcSpsInfo {
    /// 生成 ISO 14496-15 Annex E.3 规范的 WebCodecs HEVC `codec` 字符串（如 `hvc1.1.6.L120.90`）。
    pub(crate) fn webcodecs_codec_string(&self) -> String {
        let profile_space = match self.general_profile_space {
            1 => "A",
            2 => "B",
            3 => "C",
            _ => "",
        };
        // RFC 规范要求 general_profile_compatibility_flags 按 bit 反转后以十六进制输出
        let compat_rev = self.general_profile_compatibility_flags.reverse_bits();
        let tier = if self.general_tier_flag != 0 {
            'H'
        } else {
            'L'
        };

        let mut last_nonzero = 0usize;
        for (idx, &b) in self.general_constraint_indicator_flags.iter().enumerate() {
            if b != 0 {
                last_nonzero = idx + 1;
            }
        }
        let mut s = format!(
            "hvc1.{profile_space}{}.{compat_rev:X}.{tier}{}",
            self.general_profile_idc, self.general_level_idc
        );
        for &b in &self.general_constraint_indicator_flags[..last_nonzero] {
            s.push_str(&format!(".{b:X}"));
        }
        s
    }
}

/// 去除 EBSP 中的防竞争字节 `00 00 03` → `00 00`，得到原始 RBSP 载荷。
fn remove_emulation_prevention(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut zeros = 0usize;
    for &b in data {
        if zeros >= 2 && b == 0x03 {
            zeros = 0;
            continue;
        }
        out.push(b);
        if b == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
    out
}

/// 紧凑大端位流读取器（用于解析 HEVC SPS 指数哥伦布编码）。
struct BitReader<'a> {
    bytes: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<u8> {
        let byte_idx = self.bit_pos / 8;
        let bit_idx = 7 - (self.bit_pos % 8);
        let b = *self.bytes.get(byte_idx)?;
        self.bit_pos += 1;
        Some((b >> bit_idx) & 1)
    }

    fn read_bits(&mut self, count: u8) -> Option<u32> {
        let mut val = 0u32;
        for _ in 0..count {
            val = (val << 1) | u32::from(self.read_bit()?);
        }
        Some(val)
    }

    fn skip_bits(&mut self, count: usize) -> Option<()> {
        let next = self.bit_pos.checked_add(count)?;
        if next > self.bytes.len().saturating_mul(8) {
            return None;
        }
        self.bit_pos = next;
        Some(())
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut leading_zeros = 0u8;
        while self.read_bit()? == 0 {
            leading_zeros = leading_zeros.saturating_add(1);
            if leading_zeros > 31 {
                return None;
            }
        }
        if leading_zeros == 0 {
            return Some(0);
        }
        let suffix = self.read_bits(leading_zeros)?;
        Some(((1u32 << leading_zeros) - 1).saturating_add(suffix))
    }
}

/// 解析完整的 HEVC SPS NAL 单元（含 2 字节 NAL 头）。
pub(crate) fn parse_hevc_sps(sps_nal: &[u8]) -> Option<HevcSpsInfo> {
    if sps_nal.len() < HEVC_NAL_HEADER_LEN + 15 {
        return None;
    }
    if hevc_nal_type(sps_nal[0]) != NAL_TYPE_SPS {
        return None;
    }
    let rbsp = remove_emulation_prevention(&sps_nal[HEVC_NAL_HEADER_LEN..]);
    let mut br = BitReader::new(&rbsp);

    let _sps_vps_id = br.read_bits(4)?;
    let max_sub_layers_minus1 = br.read_bits(3)? as u8;
    let temporal_id_nesting_flag = br.read_bit()?;

    // profile_tier_level(1, sps_max_sub_layers_minus1)
    let general_profile_space = br.read_bits(2)? as u8;
    let general_tier_flag = br.read_bit()?;
    let general_profile_idc = br.read_bits(5)? as u8;
    let general_profile_compatibility_flags = br.read_bits(32)?;
    let mut general_constraint_indicator_flags = [0u8; 6];
    for slot in &mut general_constraint_indicator_flags {
        *slot = br.read_bits(8)? as u8;
    }
    let general_level_idc = br.read_bits(8)? as u8;

    let mut sub_layer_profile_present = [false; 7];
    let mut sub_layer_level_present = [false; 7];
    let sub_layers = (max_sub_layers_minus1 as usize).min(7);
    for i in 0..sub_layers {
        sub_layer_profile_present[i] = br.read_bit()? != 0;
        sub_layer_level_present[i] = br.read_bit()? != 0;
    }
    if max_sub_layers_minus1 > 0 {
        for _ in sub_layers..8 {
            br.skip_bits(2)?;
        }
    }
    for i in 0..sub_layers {
        if sub_layer_profile_present[i] {
            br.skip_bits(88)?;
        }
        if sub_layer_level_present[i] {
            br.skip_bits(8)?;
        }
    }

    let _sps_id = br.read_ue()?;
    let chroma_format_idc = br.read_ue()? as u8;
    if chroma_format_idc == 3 {
        br.skip_bits(1)?; // separate_colour_plane_flag
    }
    let raw_width = br.read_ue()?;
    let raw_height = br.read_ue()?;

    let conformance_window_flag = br.read_bit()? != 0;
    let (crop_left, crop_right, crop_top, crop_bottom) = if conformance_window_flag {
        (br.read_ue()?, br.read_ue()?, br.read_ue()?, br.read_ue()?)
    } else {
        (0, 0, 0, 0)
    };
    let bit_depth_luma_minus8 = br.read_ue()? as u8;
    let bit_depth_chroma_minus8 = br.read_ue()? as u8;

    // 依据 ISO/IEC 23008-2 §7.4.3.2.1 计算 SubWidthC / SubHeightC
    let (sub_w, sub_h) = match chroma_format_idc {
        1 => (2u32, 2u32), // 4:2:0
        2 => (2u32, 1u32), // 4:2:2
        _ => (1u32, 1u32), // 4:0:0 / 4:4:4
    };
    let crop_left_px = sub_w.saturating_mul(crop_left);
    let crop_top_px = sub_h.saturating_mul(crop_top);
    let width = raw_width
        .saturating_sub(sub_w.saturating_mul(crop_left.saturating_add(crop_right)))
        .max(2);
    let height = raw_height
        .saturating_sub(sub_h.saturating_mul(crop_top.saturating_add(crop_bottom)))
        .max(2);

    Some(HevcSpsInfo {
        width,
        height,
        coded_width: raw_width.max(width),
        coded_height: raw_height.max(height),
        crop_left: crop_left_px,
        crop_top: crop_top_px,
        general_profile_space,
        general_tier_flag,
        general_profile_idc,
        general_profile_compatibility_flags,
        general_constraint_indicator_flags,
        general_level_idc,
        chroma_format_idc,
        bit_depth_luma_minus8,
        bit_depth_chroma_minus8,
        max_sub_layers_minus1,
        temporal_id_nesting_flag,
    })
}

/// 构造 ISO/IEC 14496-15 `HEVCDecoderConfigurationRecord`（同时用于 MP4 `hvcC` box 与 WebCodecs `description`）。
pub(crate) fn build_hvcc_payload(
    sps_info: &HevcSpsInfo,
    vps: &[u8],
    sps: &[u8],
    pps: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(23 + 3 * 5 + vps.len() + sps.len() + pps.len());
    out.push(1); // configurationVersion
    out.push(
        ((sps_info.general_profile_space & 0x03) << 6)
            | ((sps_info.general_tier_flag & 0x01) << 5)
            | (sps_info.general_profile_idc & 0x1f),
    );
    out.extend_from_slice(&sps_info.general_profile_compatibility_flags.to_be_bytes());
    out.extend_from_slice(&sps_info.general_constraint_indicator_flags);
    out.push(sps_info.general_level_idc);
    out.extend_from_slice(&0xF000u16.to_be_bytes()); // min_spatial_segmentation_idc = 0
    out.push(0xFC); // parallelismType = 0
    out.push(0xFC | (sps_info.chroma_format_idc & 0x03));
    out.push(0xF8 | (sps_info.bit_depth_luma_minus8 & 0x07));
    out.push(0xF8 | (sps_info.bit_depth_chroma_minus8 & 0x07));
    out.extend_from_slice(&0u16.to_be_bytes()); // avgFrameRate = 0 (variable)
    // constantFrameRate=0, numTemporalLayers=max_sub_layers_minus1+1, temporalIdNested, lengthSizeMinusOne=3 (4-byte lengths)
    let num_temporal_layers = sps_info.max_sub_layers_minus1.saturating_add(1).min(7);
    out.push((num_temporal_layers << 3) | ((sps_info.temporal_id_nesting_flag & 0x01) << 2) | 0x03);

    let arrays: [(u8, &[u8]); 3] = [
        (NAL_TYPE_VPS, vps),
        (NAL_TYPE_SPS, sps),
        (NAL_TYPE_PPS, pps),
    ];
    out.push(arrays.len() as u8);
    for (nal_t, nal) in arrays {
        let Ok(len_u16) = u16::try_from(nal.len()) else {
            return Vec::new();
        };
        // array_completeness = 1 (0x80)
        out.push(0x80 | (nal_t & 0x3f));
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&len_u16.to_be_bytes());
        out.extend_from_slice(nal);
    }
    out
}

/// 将一帧内的 NAL 列表编码为 4 字节大端长度前缀（HVCC 格式），跳过 AUD 与带内参数集。
pub(crate) fn encode_hvcc_access_unit(nals: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    for nal in nals {
        if nal.len() < HEVC_NAL_HEADER_LEN {
            continue;
        }
        let t = hevc_nal_type(nal[0]);
        if matches!(t, NAL_TYPE_AUD | NAL_TYPE_VPS | NAL_TYPE_SPS | NAL_TYPE_PPS) {
            continue;
        }
        out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
        out.extend_from_slice(nal);
    }
    out
}

/// 一帧完整的 HEVC 访问单元（Access Unit）。
#[derive(Debug, Clone)]
pub(crate) struct HevcAccessUnit {
    pub(crate) rtp_ts: u32,
    pub(crate) is_sync: bool,
    pub(crate) hvcc_data: Vec<u8>,
    pub(crate) param_gen: u64,
    /// 本帧打包时对应的参数集快照，防止下一时间戳带新 SPS 刷新时新旧错配。
    pub(crate) params: Option<Arc<HevcParamSets>>,
}

/// 当前缓存的完整 HEVC 参数集快照。
#[derive(Debug, Clone)]
pub(crate) struct HevcParamSets {
    pub(crate) param_gen: u64,
    #[allow(dead_code)]
    pub(crate) vps: Vec<u8>,
    #[allow(dead_code)]
    pub(crate) sps: Vec<u8>,
    #[allow(dead_code)]
    pub(crate) pps: Vec<u8>,
    pub(crate) sps_info: HevcSpsInfo,
    pub(crate) hvcc: Vec<u8>,
    pub(crate) codec_string: String,
}

/// RTP 序号带 16 位回绕比较（RFC 1982）。
#[inline]
fn seq_less_than(a: u16, b: u16) -> bool {
    let diff = b.wrapping_sub(a);
    diff != 0 && diff < 0x8000
}

/// RFC 7798 RTP/HEVC Access Unit 组装器。
///
/// 按 RTP 序号重排后合并分片，一旦 `marker` 置位或遇到新的 RTP 时间戳立即产出一帧完整 [`HevcAccessUnit`]，
/// 确保实时预览无 1 帧滞后且 MP4 样本时间戳精确对应 90 kHz 媒体时钟。
#[derive(Debug, Default)]
pub(crate) struct HevcAuAssembler {
    reorder: BTreeMap<u16, (u32, bool, Vec<u8>)>,
    reorder_stalled_since: Option<std::time::Instant>,
    next_seq: Option<u16>,
    fu_buffer: Vec<u8>,
    fu_active: bool,
    cur_ts: Option<u32>,
    cur_nals: Vec<Vec<u8>>,
    cur_bytes: usize,
    cur_has_vcl: bool,
    cur_is_sync: bool,
    vps: Option<Vec<u8>>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    sps_info: Option<HevcSpsInfo>,
    cached_params: Option<Arc<HevcParamSets>>,
    param_gen: u64,
}

impl HevcAuAssembler {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 推入一个 RTP 包并返回本批完成的全部 [`HevcAccessUnit`]。
    pub(crate) fn push(
        &mut self,
        seq: u16,
        timestamp: u32,
        marker: bool,
        payload: &[u8],
    ) -> Vec<HevcAccessUnit> {
        let mut ready = Vec::new();
        if self.next_seq.is_none() {
            self.next_seq = Some(seq);
        }
        if let Some(next) = self.next_seq
            && seq_less_than(seq, next)
        {
            return ready;
        }
        self.reorder
            .insert(seq, (timestamp, marker, payload.to_vec()));
        self.drain_in_order(&mut ready);

        if self.reorder.is_empty() {
            self.reorder_stalled_since = None;
        } else {
            let stalled_at = self
                .reorder_stalled_since
                .get_or_insert_with(std::time::Instant::now);
            if self.reorder.len() > MAX_REORDER_BUFFER || stalled_at.elapsed() >= MAX_REORDER_WAIT {
                // 按 RFC 1982 回绕距离选出游标后最早的包，避免 65535→0 回绕时错跳至 0
                let cursor = self.next_seq.unwrap_or(seq);
                if let Some(earliest) = self
                    .reorder
                    .keys()
                    .copied()
                    .min_by_key(|&k| k.wrapping_sub(cursor))
                {
                    // 丢弃跨缺口前尚未完成的残缺 AU 与 FU 分片，防止与后续帧拼接损坏
                    self.reset_fu();
                    self.cur_ts = None;
                    self.cur_nals.clear();
                    self.cur_bytes = 0;
                    self.cur_has_vcl = false;
                    self.cur_is_sync = false;
                    self.reorder.retain(|&k, _| !seq_less_than(k, earliest));
                    self.next_seq = Some(earliest);
                    self.reorder_stalled_since = None;
                    self.drain_in_order(&mut ready);
                    if !self.reorder.is_empty() {
                        self.reorder_stalled_since = Some(std::time::Instant::now());
                    }
                }
            }
        }
        ready
    }

    /// 返回当前已观察到的完整参数集（VPS/SPS/PPS）快照。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn params(&self) -> Option<&Arc<HevcParamSets>> {
        self.cached_params.as_ref()
    }

    fn drain_in_order(&mut self, ready: &mut Vec<HevcAccessUnit>) {
        while let Some(next) = self.next_seq {
            let Some((ts, marker, payload)) = self.reorder.remove(&next) else {
                break;
            };
            if let Some(prev_ts) = self.cur_ts
                && prev_ts != ts
            {
                self.flush_current_au(ready);
            }
            self.cur_ts = Some(ts);
            self.process_payload(&payload);
            if marker {
                self.flush_current_au(ready);
            }
            self.next_seq = Some(next.wrapping_add(1));
        }
    }

    fn flush_current_au(&mut self, ready: &mut Vec<HevcAccessUnit>) {
        let Some(ts) = self.cur_ts.take() else {
            return;
        };
        if self.cur_has_vcl {
            let hvcc_data = encode_hvcc_access_unit(&self.cur_nals);
            if !hvcc_data.is_empty() {
                ready.push(HevcAccessUnit {
                    rtp_ts: ts,
                    is_sync: self.cur_is_sync,
                    hvcc_data,
                    param_gen: self.param_gen,
                    params: self.cached_params.clone(),
                });
            }
        }
        self.cur_nals.clear();
        self.cur_bytes = 0;
        self.cur_has_vcl = false;
        self.cur_is_sync = false;
        self.reset_fu();
    }

    fn process_payload(&mut self, payload: &[u8]) {
        if payload.len() < HEVC_NAL_HEADER_LEN {
            return;
        }
        match hevc_nal_type(payload[0]) {
            NAL_TYPE_AP => self.process_aggregation(payload),
            NAL_TYPE_FU => self.process_fragmentation(payload),
            _ => {
                self.reset_fu();
                self.record_nal(payload.to_vec());
            }
        }
    }

    fn process_aggregation(&mut self, payload: &[u8]) {
        self.reset_fu();
        let mut off = HEVC_NAL_HEADER_LEN;
        while off + 2 <= payload.len() {
            let size = u16::from_be_bytes([payload[off], payload[off + 1]]) as usize;
            off += 2;
            let Some(nal) = payload.get(off..off + size) else {
                break;
            };
            self.record_nal(nal.to_vec());
            off += size;
        }
    }

    fn process_fragmentation(&mut self, payload: &[u8]) {
        if payload.len() < HEVC_NAL_HEADER_LEN + 1 {
            return;
        }
        let fu_header = payload[2];
        let start = fu_header & 0x80 != 0;
        let end = fu_header & 0x40 != 0;
        let fu_type = fu_header & 0x3f;
        let fragment = &payload[3..];

        if start {
            let b0 = (payload[0] & 0x81) | (fu_type << 1);
            let b1 = payload[1];
            self.fu_buffer.clear();
            self.fu_buffer.push(b0);
            self.fu_buffer.push(b1);
            self.fu_buffer.extend_from_slice(fragment);
            self.fu_active = true;
        } else if self.fu_active {
            if self.fu_buffer.len().saturating_add(fragment.len()) > MAX_AU_BYTES {
                self.reset_fu();
                return;
            }
            self.fu_buffer.extend_from_slice(fragment);
        } else {
            return;
        }

        if end && self.fu_active {
            let nal = std::mem::take(&mut self.fu_buffer);
            self.fu_active = false;
            self.record_nal(nal);
        }
    }

    fn record_nal(&mut self, nal: Vec<u8>) {
        if nal.len() < HEVC_NAL_HEADER_LEN {
            return;
        }
        let t = hevc_nal_type(nal[0]);
        let mut params_changed = false;
        match t {
            NAL_TYPE_VPS => {
                if self.vps.as_deref() != Some(nal.as_slice()) {
                    self.vps = Some(nal.clone());
                    params_changed = true;
                }
            }
            NAL_TYPE_SPS => {
                if self.sps.as_deref() != Some(nal.as_slice())
                    && let Some(info) = parse_hevc_sps(&nal)
                {
                    self.sps_info = Some(info);
                    self.sps = Some(nal.clone());
                    params_changed = true;
                }
            }
            NAL_TYPE_PPS if self.pps.as_deref() != Some(nal.as_slice()) => {
                self.pps = Some(nal.clone());
                params_changed = true;
            }
            _ => {}
        }
        if params_changed
            && let (Some(vps), Some(sps), Some(pps), Some(info)) =
                (&self.vps, &self.sps, &self.pps, &self.sps_info)
        {
            let hvcc = build_hvcc_payload(info, vps, sps, pps);
            if !hvcc.is_empty() {
                self.param_gen = self.param_gen.saturating_add(1);
                let codec_string = info.webcodecs_codec_string();
                self.cached_params = Some(Arc::new(HevcParamSets {
                    param_gen: self.param_gen,
                    vps: vps.clone(),
                    sps: sps.clone(),
                    pps: pps.clone(),
                    sps_info: info.clone(),
                    hvcc,
                    codec_string,
                }));
            }
        }

        if t == NAL_TYPE_AUD {
            return;
        }
        if is_vcl_nal(t) {
            self.cur_has_vcl = true;
            if is_irap_nal(t) {
                self.cur_is_sync = true;
            }
        }
        if self.cur_bytes.saturating_add(nal.len()) <= MAX_AU_BYTES {
            self.cur_bytes = self.cur_bytes.saturating_add(nal.len());
            self.cur_nals.push(nal);
        }
    }

    fn reset_fu(&mut self) {
        self.fu_buffer.clear();
        self.fu_active = false;
    }
}

/// 单个 MP4 视频样本元数据（常驻内存仅 16 字节/帧）。
#[derive(Debug, Clone, Copy)]
struct SampleMeta {
    size: u32,
    rtp_ts: u32,
    is_sync: bool,
    /// 对应 `stsd` 中的 1-based `hvc1` 描述索引（支持录制中途旋转切换分辨率/SPS）。
    sample_desc_idx: u32,
}

/// 纯 Rust 流式 HEVC-in-MP4（`hvc1` + `hvcC`）写入器。
pub(crate) struct HevcMp4Writer {
    writer: BufWriter<File>,
    mdat_start: u64,
    mdat_payload_bytes: u64,
    first_chunk_offset: u64,
    samples: Vec<SampleMeta>,
    param_entries: Vec<Arc<HevcParamSets>>,
    /// 当前生效的 1-based `stsd` 描述索引（修复 A→B→A 旋转后错误比对 `last()` 导致 P 帧全丢）。
    active_desc_idx: Option<u32>,
}

impl HevcMp4Writer {
    /// 创建目标 `.mp4` 文件并写入 `ftyp` 与 64 位 `mdat` 占位头部。
    pub(crate) fn create(path: &Path) -> Result<Self, String> {
        let file = File::create(path).map_err(|e| format!("Failed to create MP4 file: {e}"))?;
        let mut writer = BufWriter::with_capacity(256 * 1024, file);

        let ftyp = make_box(b"ftyp", |b| {
            b.extend_from_slice(b"isom");
            b.extend_from_slice(&0x0000_0200u32.to_be_bytes());
            b.extend_from_slice(b"isom");
            b.extend_from_slice(b"iso2");
            b.extend_from_slice(b"mp41");
            b.extend_from_slice(b"hvc1");
        });
        writer
            .write_all(&ftyp)
            .map_err(|e| format!("Failed to write MP4 ftyp: {e}"))?;
        let mdat_start = ftyp.len() as u64;
        writer
            .write_all(&1u32.to_be_bytes())
            .and_then(|()| writer.write_all(b"mdat"))
            .and_then(|()| writer.write_all(&MDAT_HEADER_BYTES.to_be_bytes()))
            .map_err(|e| format!("Failed to write MP4 mdat header: {e}"))?;

        Ok(Self {
            writer,
            mdat_start,
            mdat_payload_bytes: 0,
            first_chunk_offset: mdat_start + MDAT_HEADER_BYTES,
            samples: Vec::new(),
            param_entries: Vec::new(),
            active_desc_idx: None,
        })
    }

    /// 写入一帧完整的 HVCC 访问单元；首帧及参数集切换后自动等待有效关键帧（IRAP）并按需追加 `stsd` 描述。
    pub(crate) fn write_access_unit(
        &mut self,
        au: &HevcAccessUnit,
        params: &Arc<HevcParamSets>,
    ) -> Result<bool, String> {
        if au.hvcc_data.is_empty() {
            return Ok(false);
        }
        let sample_desc_idx = if self.param_entries.is_empty() {
            if !au.is_sync {
                return Ok(false);
            }
            self.param_entries.push(Arc::clone(params));
            1u32
        } else if let Some(active_idx) = self.active_desc_idx
            && self
                .param_entries
                .get((active_idx - 1) as usize)
                .is_some_and(|cur| cur.hvcc == params.hvcc)
        {
            active_idx
        } else {
            // 参数集发生变化（如设备旋转）：非关键帧无法引用旧 SPS/PPS，等待下一个 IRAP
            if !au.is_sync {
                return Ok(false);
            }
            if let Some(pos) = self
                .param_entries
                .iter()
                .position(|entry| entry.hvcc == params.hvcc)
            {
                pos as u32 + 1
            } else {
                self.param_entries.push(Arc::clone(params));
                self.param_entries.len() as u32
            }
        };
        self.active_desc_idx = Some(sample_desc_idx);
        let Ok(size_u32) = u32::try_from(au.hvcc_data.len()) else {
            return Err("HEVC access unit exceeds 4 GiB limit".to_string());
        };
        self.writer
            .write_all(&au.hvcc_data)
            .map_err(|e| format!("Failed to write MP4 sample data: {e}"))?;
        self.mdat_payload_bytes = self.mdat_payload_bytes.saturating_add(size_u32 as u64);
        self.samples.push(SampleMeta {
            size: size_u32,
            rtp_ts: au.rtp_ts,
            is_sync: au.is_sync,
            sample_desc_idx,
        });
        Ok(true)
    }

    /// 是否已至少写入一帧有效关键帧视频样本。
    #[allow(dead_code)]
    pub(crate) fn has_frames(&self) -> bool {
        !self.samples.is_empty()
    }

    /// 完成封装：回填 `mdat` 64 位长度并在文件尾部追加完整 `moov` 索引。
    pub(crate) fn finish(mut self) -> Result<u64, String> {
        if self.param_entries.is_empty() || self.samples.is_empty() {
            return Err("ERR_CODE:SCREEN_RECORD_EMPTY".to_string());
        }

        let mut durations: Vec<u32> = Vec::with_capacity(self.samples.len());
        for i in 0..self.samples.len() {
            let delta = if i + 1 < self.samples.len() {
                let raw = self.samples[i + 1]
                    .rtp_ts
                    .wrapping_sub(self.samples[i].rtp_ts);
                // 区分时间戳回退/异常（>=2^31）与合法静止画面间隔（按 60s 上界截断）
                if raw == 0 || raw >= 0x8000_0000 {
                    DEFAULT_SAMPLE_DELTA_TICKS
                } else {
                    raw.min(MAX_SAMPLE_DELTA_TICKS)
                }
            } else {
                DEFAULT_SAMPLE_DELTA_TICKS
            };
            durations.push(delta);
        }
        let total_duration: u64 = durations.iter().map(|&d| d as u64).sum();
        let moov = build_moov_box(
            &self.param_entries,
            &self.samples,
            &durations,
            self.first_chunk_offset,
            total_duration,
        );

        self.writer
            .write_all(&moov)
            .map_err(|e| format!("Failed to write MP4 moov: {e}"))?;
        let total_mdat_size = MDAT_HEADER_BYTES.saturating_add(self.mdat_payload_bytes);
        self.writer
            .seek(SeekFrom::Start(self.mdat_start + 8))
            .map_err(|e| format!("Failed to seek MP4 mdat header: {e}"))?;
        self.writer
            .write_all(&total_mdat_size.to_be_bytes())
            .map_err(|e| format!("Failed to patch MP4 mdat size: {e}"))?;
        self.writer
            .flush()
            .map_err(|e| format!("Failed to flush MP4 writer: {e}"))?;
        Ok(total_duration.saturating_mul(1000) / HEVC_TIMESCALE as u64)
    }
}

fn make_box(box_type: &[u8; 4], fill: impl FnOnce(&mut Vec<u8>)) -> Vec<u8> {
    let mut payload = Vec::new();
    fill(&mut payload);
    let total = (8 + payload.len()) as u32;
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(box_type);
    out.extend_from_slice(&payload);
    out
}

fn make_full_box(
    box_type: &[u8; 4],
    version: u8,
    flags: u32,
    fill: impl FnOnce(&mut Vec<u8>),
) -> Vec<u8> {
    make_box(box_type, |b| {
        b.push(version);
        let fb = flags.to_be_bytes();
        b.extend_from_slice(&fb[1..4]);
        fill(b);
    })
}

fn write_identity_matrix(b: &mut Vec<u8>) {
    let matrix: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
    for v in matrix {
        b.extend_from_slice(&v.to_be_bytes());
    }
}

fn build_moov_box(
    param_entries: &[Arc<HevcParamSets>],
    samples: &[SampleMeta],
    durations: &[u32],
    first_chunk_offset: u64,
    total_duration: u64,
) -> Vec<u8> {
    let width = param_entries[0].sps_info.width;
    let height = param_entries[0].sps_info.height;

    let mvhd = make_full_box(b"mvhd", 1, 0, |b| {
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&HEVC_TIMESCALE.to_be_bytes());
        b.extend_from_slice(&total_duration.to_be_bytes());
        b.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        b.extend_from_slice(&0x0100u16.to_be_bytes());
        b.extend_from_slice(&[0u8; 10]);
        write_identity_matrix(b);
        b.extend_from_slice(&[0u8; 24]);
        b.extend_from_slice(&2u32.to_be_bytes());
    });

    let tkhd = make_full_box(b"tkhd", 1, 0x0000_0003, |b| {
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&1u32.to_be_bytes());
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(&total_duration.to_be_bytes());
        b.extend_from_slice(&[0u8; 8]);
        b.extend_from_slice(&0u16.to_be_bytes());
        b.extend_from_slice(&0u16.to_be_bytes());
        b.extend_from_slice(&0u16.to_be_bytes());
        b.extend_from_slice(&0u16.to_be_bytes());
        write_identity_matrix(b);
        b.extend_from_slice(&(width << 16).to_be_bytes());
        b.extend_from_slice(&(height << 16).to_be_bytes());
    });

    let mdhd = make_full_box(b"mdhd", 1, 0, |b| {
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&0u64.to_be_bytes());
        b.extend_from_slice(&HEVC_TIMESCALE.to_be_bytes());
        b.extend_from_slice(&total_duration.to_be_bytes());
        b.extend_from_slice(&0x55C4u16.to_be_bytes());
        b.extend_from_slice(&0u16.to_be_bytes());
    });

    let hdlr = make_full_box(b"hdlr", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(b"vide");
        b.extend_from_slice(&[0u8; 12]);
        b.extend_from_slice(b"VideoHandler\0");
    });

    let vmhd = make_full_box(b"vmhd", 0, 1, |b| {
        b.extend_from_slice(&[0u8; 8]);
    });
    let url = make_full_box(b"url ", 0, 1, |_| {});
    let dref = make_full_box(b"dref", 0, 0, |b| {
        b.extend_from_slice(&1u32.to_be_bytes());
        b.extend_from_slice(&url);
    });
    let dinf = make_box(b"dinf", |b| b.extend_from_slice(&dref));

    let stsd = make_full_box(b"stsd", 0, 0, |b| {
        b.extend_from_slice(&(param_entries.len() as u32).to_be_bytes());
        for entry in param_entries {
            let entry_w = entry.sps_info.width;
            let entry_h = entry.sps_info.height;
            let hvcc_box = make_box(b"hvcC", |hb| hb.extend_from_slice(&entry.hvcc));
            let hvc1 = make_box(b"hvc1", |vb| {
                vb.extend_from_slice(&[0u8; 6]);
                vb.extend_from_slice(&1u16.to_be_bytes());
                vb.extend_from_slice(&[0u8; 16]);
                vb.extend_from_slice(&(entry_w as u16).to_be_bytes());
                vb.extend_from_slice(&(entry_h as u16).to_be_bytes());
                vb.extend_from_slice(&0x0048_0000u32.to_be_bytes());
                vb.extend_from_slice(&0x0048_0000u32.to_be_bytes());
                vb.extend_from_slice(&0u32.to_be_bytes());
                vb.extend_from_slice(&1u16.to_be_bytes());
                vb.extend_from_slice(&[0u8; 32]);
                vb.extend_from_slice(&0x0018u16.to_be_bytes());
                vb.extend_from_slice(&(-1i16).to_be_bytes());
                vb.extend_from_slice(&hvcc_box);
            });
            b.extend_from_slice(&hvc1);
        }
    });

    let mut stts_runs: Vec<(u32, u32)> = Vec::new();
    for &d in durations {
        if let Some(last) = stts_runs.last_mut()
            && last.1 == d
        {
            last.0 += 1;
        } else {
            stts_runs.push((1, d));
        }
    }
    let stts = make_full_box(b"stts", 0, 0, |b| {
        b.extend_from_slice(&(stts_runs.len() as u32).to_be_bytes());
        for (cnt, delta) in stts_runs {
            b.extend_from_slice(&cnt.to_be_bytes());
            b.extend_from_slice(&delta.to_be_bytes());
        }
    });

    let sync_indices: Vec<u32> = samples
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.is_sync.then_some(i as u32 + 1))
        .collect();
    let stss = make_full_box(b"stss", 0, 0, |b| {
        b.extend_from_slice(&(sync_indices.len() as u32).to_be_bytes());
        for idx in sync_indices {
            b.extend_from_slice(&idx.to_be_bytes());
        }
    });

    // 按连续相同的 sample_desc_idx 分块（单方向录制时仅 1 个 chunk）
    let mut chunks: Vec<(u64, u32, u32)> = Vec::new();
    let mut cur_offset = first_chunk_offset;
    for s in samples {
        if let Some(last) = chunks.last_mut()
            && last.2 == s.sample_desc_idx
        {
            last.1 += 1;
        } else {
            chunks.push((cur_offset, 1, s.sample_desc_idx));
        }
        cur_offset = cur_offset.saturating_add(s.size as u64);
    }
    let mut stsc_entries: Vec<(u32, u32, u32)> = Vec::new();
    for (idx, &(_, count, desc_idx)) in chunks.iter().enumerate() {
        if stsc_entries
            .last()
            .is_none_or(|last| last.1 != count || last.2 != desc_idx)
        {
            stsc_entries.push((idx as u32 + 1, count, desc_idx));
        }
    }
    let stsc = make_full_box(b"stsc", 0, 0, |b| {
        b.extend_from_slice(&(stsc_entries.len() as u32).to_be_bytes());
        for (first_chunk, count, desc_idx) in stsc_entries {
            b.extend_from_slice(&first_chunk.to_be_bytes());
            b.extend_from_slice(&count.to_be_bytes());
            b.extend_from_slice(&desc_idx.to_be_bytes());
        }
    });
    let stsz = make_full_box(b"stsz", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(&(samples.len() as u32).to_be_bytes());
        for s in samples {
            b.extend_from_slice(&s.size.to_be_bytes());
        }
    });
    let co64 = make_full_box(b"co64", 0, 0, |b| {
        b.extend_from_slice(&(chunks.len() as u32).to_be_bytes());
        for (offset, _, _) in chunks {
            b.extend_from_slice(&offset.to_be_bytes());
        }
    });

    let stbl = make_box(b"stbl", |b| {
        b.extend_from_slice(&stsd);
        b.extend_from_slice(&stts);
        b.extend_from_slice(&stss);
        b.extend_from_slice(&stsc);
        b.extend_from_slice(&stsz);
        b.extend_from_slice(&co64);
    });
    let minf = make_box(b"minf", |b| {
        b.extend_from_slice(&vmhd);
        b.extend_from_slice(&dinf);
        b.extend_from_slice(&stbl);
    });
    let mdia = make_box(b"mdia", |b| {
        b.extend_from_slice(&mdhd);
        b.extend_from_slice(&hdlr);
        b.extend_from_slice(&minf);
    });
    let trak = make_box(b"trak", |b| {
        b.extend_from_slice(&tkhd);
        b.extend_from_slice(&mdia);
    });
    make_box(b"moov", |b| {
        b.extend_from_slice(&mvhd);
        b.extend_from_slice(&trak);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::media::{Mp4Integrity, inspect_mp4_integrity};

    struct BitWriter {
        bytes: Vec<u8>,
        bit_pos: usize,
    }

    impl BitWriter {
        fn new() -> Self {
            Self {
                bytes: Vec::new(),
                bit_pos: 0,
            }
        }
        fn push_bit(&mut self, bit: u8) {
            let byte_idx = self.bit_pos / 8;
            if byte_idx == self.bytes.len() {
                self.bytes.push(0);
            }
            if bit != 0 {
                self.bytes[byte_idx] |= 1 << (7 - (self.bit_pos % 8));
            }
            self.bit_pos += 1;
        }
        fn push_bits(&mut self, val: u32, count: u8) {
            for i in (0..count).rev() {
                self.push_bit(((val >> i) & 1) as u8);
            }
        }
        fn push_ue(&mut self, val: u32) {
            let code = val + 1;
            let bits = 32 - code.leading_zeros();
            for _ in 0..(bits - 1) {
                self.push_bit(0);
            }
            self.push_bits(code, bits as u8);
        }
    }

    fn build_synthetic_sps(width: u32, height: u32, crop_right: u32, crop_bottom: u32) -> Vec<u8> {
        let mut bw = BitWriter::new();
        bw.push_bits(0, 4);
        bw.push_bits(0, 3);
        bw.push_bit(1);
        bw.push_bits(0, 2);
        bw.push_bit(0);
        bw.push_bits(1, 5);
        bw.push_bits(0x6000_0000, 32);
        bw.push_bits(0x90, 8);
        for _ in 0..5 {
            bw.push_bits(0, 8);
        }
        bw.push_bits(120, 8);
        bw.push_ue(0);
        bw.push_ue(1);
        bw.push_ue(width);
        bw.push_ue(height);
        if crop_right > 0 || crop_bottom > 0 {
            bw.push_bit(1);
            bw.push_ue(0);
            bw.push_ue(crop_right);
            bw.push_ue(0);
            bw.push_ue(crop_bottom);
        } else {
            bw.push_bit(0);
        }
        bw.push_ue(0);
        bw.push_ue(0);
        let mut nal = vec![0x42, 0x01];
        nal.extend_from_slice(&bw.bytes);
        nal
    }

    #[test]
    fn parses_hevc_sps_builds_hvcc_and_codec_string() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let sps = build_synthetic_sps(1176, 2532, 3, 0);
        let pps = vec![0x44, 0x01, 0xc1, 0x72];

        let info = parse_hevc_sps(&sps).expect("valid synthetic SPS");
        assert_eq!(info.width, 1170);
        assert_eq!(info.height, 2532);
        assert_eq!(info.coded_width, 1176);
        assert_eq!(info.coded_height, 2532);
        assert_eq!(info.crop_left, 0);
        assert_eq!(info.crop_top, 0);
        assert_eq!(info.general_profile_idc, 1);
        assert_eq!(info.general_level_idc, 120);
        assert_eq!(info.webcodecs_codec_string(), "hvc1.1.6.L120.90");

        let hvcc = build_hvcc_payload(&info, &vps, &sps, &pps);
        assert_eq!(hvcc[0], 1);
        assert_eq!(hvcc[22], 3);
        assert_eq!(hvcc[23], 0x80 | NAL_TYPE_VPS);
    }

    #[test]
    fn assembler_reorders_reassembles_fu_and_writes_valid_mp4() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let sps = build_synthetic_sps(1170, 2532, 0, 0);
        let pps = vec![0x44, 0x01, 0xc1, 0x72];
        let mut asm = HevcAuAssembler::new();

        let mut ap = vec![0x60, 0x01];
        for nal in [&vps, &sps, &pps] {
            ap.extend_from_slice(&(nal.len() as u16).to_be_bytes());
            ap.extend_from_slice(nal);
        }
        assert!(asm.push(1, 90_000, false, &ap).is_empty());
        assert!(asm.params().is_some());

        let fu_start = vec![0x62, 0x01, 0x80 | 19, 0xaa, 0xbb];
        let fu_end = vec![0x62, 0x01, 0x40 | 19, 0xcc, 0xdd];
        assert!(asm.push(3, 90_000, true, &fu_end).is_empty());
        let aus = asm.push(2, 90_000, false, &fu_start);
        assert_eq!(aus.len(), 1);
        assert!(aus[0].is_sync);
        assert_eq!(
            aus[0].hvcc_data,
            vec![0, 0, 0, 6, 0x26, 0x01, 0xaa, 0xbb, 0xcc, 0xdd]
        );

        let p_nal = vec![0x02, 0x01, 0x11, 0x22];
        let p_aus = asm.push(4, 93_000, true, &p_nal);
        assert_eq!(p_aus.len(), 1);
        assert!(!p_aus[0].is_sync);

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_hevc_test_{}_{}.mp4",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let mut writer = HevcMp4Writer::create(&tmp).unwrap();
        let params = asm.params().unwrap().clone();
        assert!(writer.write_access_unit(&aus[0], &params).unwrap());
        assert!(writer.write_access_unit(&p_aus[0], &params).unwrap());
        let dur_ms = writer.finish().unwrap();
        assert!((40..=60).contains(&dur_ms));

        let integrity = inspect_mp4_integrity(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert!(matches!(integrity, Mp4Integrity::Valid { duration_ms } if duration_ms >= 40));
    }

    #[test]
    fn wraparound_reorder_skips_lost_packet_without_stalling() {
        let mut asm = HevcAuAssembler::new();
        let p_nal = vec![0x02, 0x01, 0xaa, 0xbb];
        let mut emitted = 0usize;
        // 从 65530 跨越 16 位回绕到 140，刻意丢弃 65532
        for offset in 0u16..145 {
            let seq = 65_530u16.wrapping_add(offset);
            if seq == 65_532 {
                continue;
            }
            emitted += asm
                .push(seq, 90_000 + offset as u32 * 1_500, true, &p_nal)
                .len();
        }
        assert!(emitted >= 140);
        assert!(asm.reorder.len() <= MAX_REORDER_BUFFER);
        assert!(!asm.reorder.contains_key(&65_531));
        assert!(!asm.reorder.contains_key(&65_533));
    }

    #[test]
    fn preserves_static_gap_and_handles_param_switch_with_multi_stsd() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let sps_portrait = build_synthetic_sps(1170, 2532, 0, 0);
        let sps_landscape = build_synthetic_sps(2532, 1170, 0, 0);
        let pps = vec![0x44, 0x01, 0xc1, 0x72];
        let idr = vec![0x26, 0x01, 0xaa, 0xbb];
        let p_nal = vec![0x02, 0x01, 0x11, 0x22];

        let mut asm = HevcAuAssembler::new();
        let make_ap = |sps: &[u8]| {
            let mut ap = vec![0x60, 0x01];
            for nal in [vps.as_slice(), sps, pps.as_slice()] {
                ap.extend_from_slice(&(nal.len() as u16).to_be_bytes());
                ap.extend_from_slice(nal);
            }
            ap
        };

        assert!(
            asm.push(1, 90_000, false, &make_ap(&sps_portrait))
                .is_empty()
        );
        let old_idr = asm.push(2, 90_000, true, &idr);
        assert_eq!(old_idr.len(), 1);
        let p1 = old_idr[0].params.clone().unwrap();
        assert_eq!(p1.sps_info.width, 1170);

        // 上一帧未带 marker，由新时间戳 + 新 SPS 触发 flush：旧帧仍须携带旧参数集快照
        assert!(asm.push(3, 990_000, false, &p_nal).is_empty());
        let flushed = asm.push(4, 1_080_000, false, &make_ap(&sps_landscape));
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].params.as_ref().unwrap().sps_info.width, 1170);
        let new_idr = asm.push(5, 1_080_000, true, &idr);
        assert_eq!(new_idr.len(), 1);
        let p2 = new_idr[0].params.clone().unwrap();
        assert_eq!(p2.sps_info.width, 2532);

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_hevc_rotate_test_{}_{}.mp4",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let mut writer = HevcMp4Writer::create(&tmp).unwrap();
        assert!(writer.write_access_unit(&old_idr[0], &p1).unwrap());
        assert!(writer.write_access_unit(&flushed[0], &p1).unwrap());
        assert!(writer.write_access_unit(&new_idr[0], &p2).unwrap());
        let dur_ms = writer.finish().unwrap();
        // 10s 静态间隔（900_000 ticks）+ 1s 间隔（90_000 ticks）≈ 11s
        assert!((10_900..=11_200).contains(&dur_ms));

        let mp4_bytes = std::fs::read(&tmp).unwrap();
        assert_eq!(mp4_bytes.windows(4).filter(|w| *w == b"hvc1").count(), 3); // 1 ftyp brand + 2 stsd entries
        assert_eq!(mp4_bytes.windows(4).filter(|w| *w == b"hvcC").count(), 2);

        let integrity = inspect_mp4_integrity(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert!(matches!(integrity, Mp4Integrity::Valid { duration_ms } if duration_ms >= 10_900));
    }

    #[test]
    fn hevc_mp4_rotation_a_b_a_retains_p_frames() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let sps_a = build_synthetic_sps(1170, 2532, 0, 0);
        let sps_b = build_synthetic_sps(2532, 1170, 0, 0);
        let pps = vec![0x44, 0x01, 0xc1, 0x72];
        let info_a = parse_hevc_sps(&sps_a).unwrap();
        let info_b = parse_hevc_sps(&sps_b).unwrap();
        let params_a = Arc::new(HevcParamSets {
            param_gen: 1,
            hvcc: build_hvcc_payload(&info_a, &vps, &sps_a, &pps),
            codec_string: info_a.webcodecs_codec_string(),
            vps: vps.clone(),
            sps: sps_a,
            pps: pps.clone(),
            sps_info: info_a,
        });
        let params_b = Arc::new(HevcParamSets {
            param_gen: 2,
            hvcc: build_hvcc_payload(&info_b, &vps, &sps_b, &pps),
            codec_string: info_b.webcodecs_codec_string(),
            vps,
            sps: sps_b,
            pps,
            sps_info: info_b,
        });

        let make_au = |rtp_ts: u32, is_sync: bool, params: &Arc<HevcParamSets>| HevcAccessUnit {
            rtp_ts,
            is_sync,
            hvcc_data: vec![0, 0, 0, 4, if is_sync { 0x26 } else { 0x02 }, 0x01, 1, 2],
            param_gen: params.param_gen,
            params: Some(Arc::clone(params)),
        };

        let tmp = std::env::temp_dir().join(format!(
            "logcat_studio_hevc_aba_{}_{}.mp4",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let mut writer = HevcMp4Writer::create(&tmp).unwrap();
        // A(I, P) -> B(I, P) -> A(I, P)
        assert!(
            writer
                .write_access_unit(&make_au(0, true, &params_a), &params_a)
                .unwrap()
        );
        assert!(
            writer
                .write_access_unit(&make_au(1500, false, &params_a), &params_a)
                .unwrap()
        );
        assert!(
            writer
                .write_access_unit(&make_au(3000, true, &params_b), &params_b)
                .unwrap()
        );
        assert!(
            writer
                .write_access_unit(&make_au(4500, false, &params_b), &params_b)
                .unwrap()
        );
        assert!(
            writer
                .write_access_unit(&make_au(6000, true, &params_a), &params_a)
                .unwrap()
        );
        assert!(
            writer
                .write_access_unit(&make_au(7500, false, &params_a), &params_a)
                .unwrap()
        );

        let indices: Vec<u32> = writer.samples.iter().map(|s| s.sample_desc_idx).collect();
        assert_eq!(indices, vec![1, 1, 2, 2, 1, 1]);
        writer.finish().unwrap();
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn assembler_resets_incomplete_fu_across_timestamps() {
        let mut asm = HevcAuAssembler::new();
        // 第一帧发出 FU start 但丢失 FU end
        let fu_start = vec![0x62, 0x01, 0x80 | 1, 0xaa, 0xbb];
        assert!(asm.push(1, 90_000, false, &fu_start).is_empty());
        assert!(asm.fu_active);
        // 新时间戳切换时必须重置 FU 状态，不得把上一帧残片拼入下一帧 FU continuation
        let fu_cont_orphan = vec![0x62, 0x01, 1, 0xcc, 0xdd];
        let flushed = asm.push(2, 91_500, true, &fu_cont_orphan);
        assert!(flushed.is_empty());
        assert!(!asm.fu_active);
    }

    #[test]
    fn assembler_ignores_corrupt_sps_without_desyncing() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let valid_sps = build_synthetic_sps(1170, 2532, 0, 0);
        let pps = vec![0x44, 0x01, 0xc1, 0x72];
        let mut asm = HevcAuAssembler::new();
        let mut ap = vec![0x60, 0x01];
        for nal in [&vps, &valid_sps, &pps] {
            ap.extend_from_slice(&(nal.len() as u16).to_be_bytes());
            ap.extend_from_slice(nal);
        }
        assert!(asm.push(1, 90_000, false, &ap).is_empty());
        let before = asm.params().unwrap().clone();
        // 推送损坏/截断的 SPS（header 表示 NAL_TYPE_SPS 但内容非法）
        let corrupt_sps = vec![0x42, 0x01, 0xff];
        assert!(asm.push(2, 90_000, false, &corrupt_sps).is_empty());
        let after = asm.params().unwrap().clone();
        assert_eq!(after.param_gen, before.param_gen);
        assert_eq!(after.sps, before.sps);
        assert_eq!(after.sps_info.width, 1170);
    }
}
