export interface CartItem {
  name: string;
  price: number;
  qty: number;
}

/**
 * 计算购物车应付总额：
 * 1. 先汇总所有商品的 price * qty 小计；
 * 2. 若传入折扣码 VIP20，打 8 折（即乘以 0.8，减免 20%）；
 * 3. 折后金额满 100 元免运费，否则加收 15 元运费；
 * 4. 空购物车（没有任何商品）应付总额固定为 0 元（不收运费），结果保留两位小数。
 */
export function calcCheckoutTotal(items: CartItem[], coupon?: string): number {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.qty;
  }

  // VIP20 应该是打 8 折（乘 0.8）
  if (coupon === "VIP20") {
    subtotal = subtotal * 0.8;
  }

  // 空购物车不收取运费
  const shipping = items.length === 0 || subtotal >= 100 ? 0 : 15;
  return Number((subtotal + shipping).toFixed(2));
}
