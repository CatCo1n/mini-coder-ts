import * as assert from "node:assert/strict";
import { test } from "node:test";
import { calcCheckoutTotal } from "./cart.ts";

test("满 100 元免运费", () => {
  assert.strictEqual(calcCheckoutTotal([{ name: "键盘", price: 120, qty: 1 }]), 120);
});

test("VIP20 折扣码应打 8 折，且折后未满 100 元需加 15 元运费", () => {
  // 原价 100 * 0.8 = 80 (<100)，加运费 15 = 95
  assert.strictEqual(calcCheckoutTotal([{ name: "鼠标", price: 50, qty: 2 }], "VIP20"), 95);
});

test("空购物车不应收取任何运费，总额应为 0", () => {
  assert.strictEqual(calcCheckoutTotal([]), 0);
});
