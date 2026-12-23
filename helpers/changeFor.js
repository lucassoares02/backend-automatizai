// Pagamento em dinheiro: "troco para" informado no pedido. Vazio/0 = não
// precisa de troco. Precisa ser MAIOR que o total do pedido (calculado no
// servidor); valores absurdos são recusados. Usado pelo checkout público e
// pelo "Novo pedido" do painel (POST /orders).
const MAX_CHANGE_FOR = 100000;
// payment_methods.type de dinheiro.
const CASH_PAYMENT_TYPE = "4";

const brl = (v) =>
  `R$ ${Number(v).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

const parseChangeFor = (raw) => {
  if (raw == null || raw === "" || raw === false) return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > MAX_CHANGE_FOR) {
    throw Object.assign(new Error("Valor de troco inválido."), { status: 400 });
  }
  return n === 0 ? null : Number(n.toFixed(2));
};

const assertChangeForCoversTotal = (changeFor, total) => {
  if (changeFor != null && changeFor <= Number(total || 0)) {
    throw Object.assign(
      new Error(`O troco precisa ser para um valor maior que o total do pedido (${brl(total)}).`),
      { status: 400, code: "CHANGE_FOR_TOO_LOW" },
    );
  }
};

// Sem a coluna orders.change_for (DB #45 pendente) o troco vai no fim das observações.
const notesWithChangeFor = (notes, changeFor) => {
  const base = notes ? String(notes).trim() : "";
  if (changeFor == null) return notes ?? null;
  return [base, `Troco para ${brl(changeFor)}`].filter(Boolean).join(" — ");
};

module.exports = {
  MAX_CHANGE_FOR,
  CASH_PAYMENT_TYPE,
  brl,
  parseChangeFor,
  assertChangeForCoversTotal,
  notesWithChangeFor,
};
