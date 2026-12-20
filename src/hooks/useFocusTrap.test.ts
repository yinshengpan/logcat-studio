import { describe, expect, it } from "vitest";
import {
  getModalStackSize,
  getTopMostModal,
  isTopMostModal,
  pushModalElement,
  removeModalElement,
} from "./useFocusTrap";

function fakeEl(): HTMLElement {
  return {} as HTMLElement;
}

describe("useFocusTrap LIFO modal stack", () => {
  it("tracks topmost modal in LIFO order and handles nested removal", () => {
    const base = getModalStackSize();
    const first = fakeEl();
    const second = fakeEl();

    pushModalElement(first);
    expect(isTopMostModal(first)).toBe(true);
    expect(isTopMostModal(second)).toBe(false);
    expect(getTopMostModal()).toBe(first);
    expect(getModalStackSize()).toBe(base + 1);

    pushModalElement(second);
    expect(isTopMostModal(first)).toBe(false);
    expect(isTopMostModal(second)).toBe(true);
    expect(getTopMostModal()).toBe(second);
    expect(getModalStackSize()).toBe(base + 2);

    // Re-pushing first moves it to the top without duplicating
    pushModalElement(first);
    expect(isTopMostModal(first)).toBe(true);
    expect(getModalStackSize()).toBe(base + 2);

    removeModalElement(first);
    expect(isTopMostModal(second)).toBe(true);
    expect(getTopMostModal()).toBe(second);
    expect(getModalStackSize()).toBe(base + 1);

    removeModalElement(second);
    expect(isTopMostModal(null)).toBe(false);
    expect(getTopMostModal()).toBe(null);
    expect(getModalStackSize()).toBe(base);
  });
});
