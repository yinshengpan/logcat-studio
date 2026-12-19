/**
 * @file 二叉分屏树纯函数操作模块
 * 负责分屏插入、移除与子树上提、分割比例更新以及先序收集叶子窗格 ID。
 */
import { SplitNode } from "../types";

/**
 * 生成带语义前缀的局部唯一标识符。
 */
export function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 在二叉分屏树中定位目标窗格节点，并将其替换为包含原窗格与新窗格的 50/50 拆分容器。
 */
export function splitTreeInsert(
  node: SplitNode,
  targetPaneId: string,
  newPaneId: string,
  direction: "horizontal" | "vertical"
): SplitNode {
  if (node.type === "leaf") {
    if (node.paneId !== targetPaneId) return node;
    return {
      type: "split",
      id: makeLocalId("split"),
      direction,
      ratio: 0.5,
      first: node,
      second: { type: "leaf", paneId: newPaneId },
    };
  }
  return {
    ...node,
    first: splitTreeInsert(node.first, targetPaneId, newPaneId, direction),
    second: splitTreeInsert(node.second, targetPaneId, newPaneId, direction),
  };
}

/**
 * 从二叉分屏树中移除指定窗格，并将存活兄弟子树上提替换原拆分容器。
 */
export function splitTreeRemove(node: SplitNode, targetPaneId: string): SplitNode | null {
  if (node.type === "leaf") {
    return node.paneId === targetPaneId ? null : node;
  }
  const first = splitTreeRemove(node.first, targetPaneId);
  const second = splitTreeRemove(node.second, targetPaneId);
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

/**
 * 不可变更新分屏树中指定拆分节点的分割比例（0 ~ 1）。
 */
export function splitTreeUpdateRatio(node: SplitNode, splitId: string, ratio: number): SplitNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio };
  return {
    ...node,
    first: splitTreeUpdateRatio(node.first, splitId, ratio),
    second: splitTreeUpdateRatio(node.second, splitId, ratio),
  };
}

/**
 * 按先序遍历收集分屏树内所有叶子窗格 ID 列表。
 */
export function collectPaneIds(node: SplitNode): string[] {
  if (node.type === "leaf") return [node.paneId];
  return [...collectPaneIds(node.first), ...collectPaneIds(node.second)];
}
