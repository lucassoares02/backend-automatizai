// Papel de cada produto no cardápio (prato principal, bebida, sobremesa…)
// INFERIDO a partir do nome do produto, do nome da categoria e da descrição.
// Regra do produto: não existe classificação manual nem nada gravado no banco —
// a IA do n8n pode refinar, mas a API sempre tem esta heurística como base.

const ROLES = ["main", "drink", "dessert", "side", "combo", "service", "product"];

const ROLE_LABELS = {
  main: "prato principal",
  drink: "bebida",
  dessert: "sobremesa",
  side: "acompanhamento",
  combo: "combo",
  service: "serviço",
  product: "produto",
};

// Palavras-chave sem acento e em minúsculas. A ordem importa: o primeiro papel
// com acerto vence (ex.: "milkshake" é bebida antes de virar sobremesa por
// "sorvete" na descrição; "açaí" é sobremesa).
const KEYWORDS = [
  ["combo", ["combo", "combos", "kit", "promo familia", "combinado"]],
  ["drink", [
    "bebida", "bebidas", "refrigerante", "refri", "coca", "guarana", "fanta", "sprite", "pepsi",
    "suco", "sucos", "cerveja", "cervejas", "chopp", "chope", "agua", "aguas", "cha", "mate",
    "cafe", "cafes", "cappuccino", "capuccino", "expresso", "espresso", "latte", "drink", "drinks",
    "vinho", "vinhos", "caipirinha", "caipiroska", "dose", "whisky", "vodka", "gin", "energetico",
    "limonada", "milkshake", "milk shake", "shake", "smoothie", "vitamina", "kombucha", "tonica",
    "h2oh", "isotonico", "lata", "long neck", "garrafa", "600ml", "350ml", "2l", "1l", "frappe",
  ]],
  ["dessert", [
    "sobremesa", "sobremesas", "doce", "doces", "sorvete", "sorvetes", "acai", "pudim", "brigadeiro",
    "bolo", "bolos", "torta doce", "mousse", "pave", "brownie", "petit gateau", "cookie", "cookies",
    "chocolate", "bombom", "trufa", "palha italiana", "cheesecake", "picole", "gelato", "churros",
    "cocada", "beijinho", "copo da felicidade", "donut", "sonho", "quindim", "romeu e julieta",
    "panetone", "chocotone", "ovo de pascoa", "canjica", "pacoca", "pe de moleque", "doce de leite",
    "creme de avela", "nutella", "waffle", "crepe doce", "banoffee", "tiramisu", "macarons",
  ]],
  ["side", [
    "acompanhamento", "acompanhamentos", "porcao", "porcoes", "batata frita", "fritas", "batata",
    "onion rings", "aneis de cebola", "mandioca frita", "aipim", "polenta", "salada", "arroz",
    "farofa", "vinagrete", "molho", "molhos", "adicional", "adicionais", "extra", "extras", "pao de alho",
    "nuggets", "petisco", "petiscos", "isca", "iscas", "bolinho", "bolinhos", "entrada", "entradas",
  ]],
];

const normalizeText = (value) =>
  String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Casa a palavra inteira (ou a expressão inteira), evitando que "cha" acerte
// "chapa" ou que "agua" acerte "aguardente" só por prefixo.
const _matches = (text, keyword) => {
  if (!text) return false;
  return ` ${text} `.includes(` ${keyword} `);
};

const _roleFromText = (text) => {
  for (const [role, words] of KEYWORDS) {
    if (words.some((w) => _matches(text, w))) return role;
  }
  return null;
};

/**
 * Infere o papel do produto. Prioridade: tipo do item (serviço) → nome da
 * categoria → nome do produto → descrição (só quando nada mais deu certo, pois
 * a descrição de um lanche costuma citar "acompanha refrigerante").
 *
 * @param {{name?: string, description?: string, category_name?: string, item_type?: string}} item
 * @param {{businessSegment?: string}} [options]
 */
const inferProductRole = (item = {}, { businessSegment } = {}) => {
  if (item.item_type === "service") return "service";
  const category = normalizeText(item.category_name);
  const name = normalizeText(item.name);

  // Categorias genéricas ("Mais vendidos", "Especial de Natal") não dizem o
  // papel; nelas o nome do produto decide.
  const fromCategory = _roleFromText(category);
  const fromName = _roleFromText(name);
  if (fromCategory && fromCategory !== "combo") return fromName === "combo" ? "combo" : fromCategory;
  if (fromName) return fromName;
  if (fromCategory) return fromCategory;

  const fromDescription = _roleFromText(normalizeText(item.description));
  // Na descrição só aceitamos papéis "fortes" (bebida/sobremesa) quando a
  // descrição é curta — descrições longas de pratos citam bebidas inclusas.
  if (fromDescription && normalizeText(item.description).split(" ").length <= 8) {
    return fromDescription;
  }

  const segment = normalizeText(businessSegment);
  if (segment && !["alimentacao", "food", "restaurante"].includes(segment)) return "product";
  return "main";
};

module.exports = { ROLES, ROLE_LABELS, inferProductRole, normalizeText };
