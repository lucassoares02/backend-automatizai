// Combo de campanha ("leve X + Y por R$ Z") — funções puras.
//
// O combo reaproveita os combos de Promoções (tabelas promotions /
// promotion_items), que o pedido público já precifica no servidor: o preço do
// combo é rateado entre os itens pela proporção final/original. A campanha
// guarda o combo em campaigns.promotion_id; o combo só aparece no cardápio e
// só vale no pedido enquanto o desconto da campanha estiver ativo.
//
// O servidor sempre recalcula o preço original pelos preços do cardápio —
// nunca usa preço enviado pelo cliente.

const MAX_COMBO_ITEMS = 6;
const MAX_ITEM_QUANTITY = 10;
const MIN_COMBO_DISCOUNT = 1; // %: combo precisa ser mais barato que os itens separados
const MAX_COMBO_DISCOUNT = 90;

const _invalid = (message) => Object.assign(new Error(message), { status: 400 });
const _round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

/**
 * Normaliza o combo enviado (criação/edição de campanha ou sugestão da IA).
 * Retorna `null` quando não há combo, `{ items, final_price }` quando válido.
 * Com `strict`, lança 400 para qualquer valor inválido; sem, devolve null.
 */
const normalizeComboInput = (raw, { strict = false } = {}) => {
  if (raw === undefined || raw === null || raw === false) return null;
  const fail = (message) => {
    if (strict) throw _invalid(message);
    return null;
  };
  if (typeof raw !== "object" || Array.isArray(raw)) return fail("Combo inválido.");

  const merged = new Map();
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    const id = Number(it?.menu_item_id);
    const qty = it?.quantity === undefined || it?.quantity === null ? 1 : Number(it.quantity);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return fail("Combo: produto inválido.");
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_ITEM_QUANTITY) return fail("Combo: quantidade inválida.");
    merged.set(id, Math.min(MAX_ITEM_QUANTITY, (merged.get(id) || 0) + qty));
  }
  const items = [...merged.entries()].map(([menu_item_id, quantity]) => ({ menu_item_id, quantity }));
  if (!items.length) return fail("Escolha os produtos do combo.");
  if (items.length > MAX_COMBO_ITEMS) return fail(`O combo pode ter no máximo ${MAX_COMBO_ITEMS} produtos.`);
  if (items.reduce((sum, i) => sum + i.quantity, 0) < 2) return fail("O combo precisa ter pelo menos 2 itens.");

  const finalPrice = Number(raw.final_price);
  if (!Number.isFinite(finalPrice) || finalPrice <= 0) return fail("Informe o preço do combo.");
  return { items, final_price: _round2(finalPrice) };
};

/**
 * Preço do combo a partir dos preços do cardápio (`pricesById`: Map id → preço).
 * Retorna { items, original_price, final_price, discount_percent } ou lança 400.
 */
const priceCombo = (combo, pricesById) => {
  let original = 0;
  const items = combo.items.map((it) => {
    const price = Number(pricesById.get(Number(it.menu_item_id)));
    if (!Number.isFinite(price) || price <= 0) throw _invalid("Combo: produto não encontrado no cardápio desta empresa.");
    original += price * it.quantity;
    return { ...it, unit_price: _round2(price) };
  });
  original = _round2(original);
  const final = _round2(combo.final_price);
  const pct = original > 0 ? (1 - final / original) * 100 : 0;
  if (!(final < original) || pct < MIN_COMBO_DISCOUNT) {
    throw _invalid("O preço do combo precisa ser menor que a soma dos produtos separados.");
  }
  if (pct > MAX_COMBO_DISCOUNT) throw _invalid(`O desconto do combo pode ser de no máximo ${MAX_COMBO_DISCOUNT}%.`);
  return { items, original_price: original, final_price: final, discount_percent: _round2(pct) };
};

/**
 * Preço "redondo" para o combo (termina em ,90) com o desconto desejado,
 * respeitando o teto de desconto (o menor `max_discount_percent` dos itens,
 * já que o desconto do combo é rateado proporcionalmente entre todos).
 * `items`: [{ price, quantity, max_discount_percent }]. Retorna null se não
 * couber ao menos `minPercent` de desconto.
 */
const suggestComboPrice = (items, desiredPercent, { minPercent = 5 } = {}) => {
  const original = _round2(items.reduce((sum, i) => sum + Number(i.price) * (Number(i.quantity) || 1), 0));
  if (!(original > 0)) return null;
  const cap = Math.min(MAX_COMBO_DISCOUNT, ...items.map((i) => (Number.isFinite(Number(i.max_discount_percent)) ? Number(i.max_discount_percent) : MAX_COMBO_DISCOUNT)));
  const pct = Math.min(desiredPercent, cap);
  if (pct < minPercent) return null;
  const exact = original * (1 - pct / 100);
  // Arredonda para ,90 abaixo/acima, desde que continue dentro de [minPercent, cap].
  const candidates = [Math.floor(exact) + 0.9, Math.floor(exact) - 0.1, exact]
    .map(_round2)
    .filter((v) => v > 0);
  for (const v of candidates) {
    const d = (1 - v / original) * 100;
    if (d >= minPercent && d <= cap) {
      return { original_price: original, final_price: v, discount_percent: _round2(d) };
    }
  }
  return null;
};

/** Desconto concedido por uma linha de combo (item já com o preço rateado). */
const comboLineDiscount = (line, combo) => {
  const original = Number(combo?.original_price);
  const final = Number(combo?.final_price);
  if (!(original > 0) || !(final > 0) || final >= original) return 0;
  const paid = Number(line?.item_price) * (Number(line?.quantity) || 0);
  return paid > 0 ? _round2(paid * (original / final - 1)) : 0;
};

module.exports = {
  MAX_COMBO_ITEMS,
  normalizeComboInput,
  priceCombo,
  suggestComboPrice,
  comboLineDiscount,
};
