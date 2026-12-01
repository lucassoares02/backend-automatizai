const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const ordersService = require("../services/ordersService");
const appointmentsService = require("../services/appointmentsService");
const { authorizeByLookup } = require("../src/middlewares/authorize");

let companyId = 7;
let appointmentStatus = "done";
let photosCount = 0;
let updateError = null;
let uploaderColumn = false;
const writes = [];
const orderStatusCalls = [];

pool.query = async (sql, params = []) => {
  if (sql.includes("SELECT company_id FROM appointments")) {
    return companyId == null ? { rows: [], rowCount: 0 } : { rows: [{ company_id: companyId }], rowCount: 1 };
  }
  if (sql.includes("information_schema.columns")) {
    return uploaderColumn && params.includes("uploaded_by_user_id") ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (sql.includes("SELECT to_regclass")) return { rows: [{ name: "appointment_photos" }], rowCount: 1 };
  if (sql.includes("FROM appointments WHERE id = $1 LIMIT 1")) {
    return [{ id: 31, order_id: 80, status: appointmentStatus }].length && params[0] === 31
      ? { rows: [{ id: 31, order_id: 80, status: appointmentStatus }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (sql.includes("SET status = 'in_progress'")) {
    writes.push({ sql, params });
    if (updateError) throw updateError;
    appointmentStatus = "in_progress";
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes("SELECT id, status FROM appointments WHERE id = $1 AND company_id = $2")) {
    return params[0] === 31 && params[1] === 7
      ? { rows: [{ id: 31, status: appointmentStatus }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (sql.includes("COUNT(*)::int AS n FROM appointment_photos")) return { rows: [{ n: photosCount }], rowCount: 1 };
  if (sql.includes("INSERT INTO appointment_photos")) {
    writes.push({ sql, params });
    return { rows: [{ id: 94, url: params[3], created_at: new Date() }], rowCount: 1 };
  }
  if (sql.includes("DELETE FROM appointment_photos p USING appointments a")) {
    writes.push({ sql, params });
    return params[1] === 31 && params[2] === 7
      ? { rows: [{ id: params[0] }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  return { rows: [], rowCount: 0 };
};

ordersService.updateStatus = async (id, status, note) => {
  orderStatusCalls.push({ id, status, note });
  return { id, status };
};

const runAuthorization = (companies, id = "31") => new Promise((resolve) => {
  const req = { params: { id }, userCompanies: companies };
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; resolve(this.statusCode); return this; },
  };
  authorizeByLookup("SELECT company_id FROM appointments WHERE id = $1", "id")(req, res, () => {
    req.authorizedCompanyId = companyId;
    resolve(200);
  });
});

test.beforeEach(() => {
  companyId = 7;
  appointmentStatus = "done";
  photosCount = 0;
  uploaderColumn = false;
  updateError = null;
  writes.length = 0;
  orderStatusCalls.length = 0;
});

test("autorização de appointment nega outra empresa e retorna 404 para ID ausente", async () => {
  assert.equal(await runAuthorization([9]), 403);
  companyId = null;
  assert.equal(await runAuthorization([7]), 404);
  companyId = 7;
  assert.equal(await runAuthorization([7]), 200);
});

test("reabre somente concluídos, atualiza pedido e é idempotente em andamento", async () => {
  const reopened = await appointmentsService.reopenAppointment(31);
  assert.equal(reopened.status, "in_progress");
  assert.equal(orderStatusCalls[0].status, 3);
  assert.equal(orderStatusCalls[0].note, "Atendimento reaberto pela loja");
  assert.equal((await appointmentsService.reopenAppointment(31)).already, true);
  assert.equal(orderStatusCalls.length, 1);
  appointmentStatus = "confirmed";
  await assert.rejects(() => appointmentsService.reopenAppointment(31), { status: 409, code: "invalid_status" });
  appointmentStatus = "done";
  updateError = Object.assign(new Error("overlap"), { code: "23P01" });
  await assert.rejects(() => appointmentsService.reopenAppointment(31), { status: 409, code: "slot_taken" });
});

test("upload da loja fica no escopo da empresa e grava professional_id nulo", async () => {
  const uploaded = [];
  const photo = await appointmentsService.addPhotoForStore(
    31,
    7,
    { buffer: Buffer.from("image"), mimetype: "image/webp", originalname: "foto.webp" },
    async (_buffer, filename, mime) => {
      uploaded.push({ filename, mime });
      return { url: `https://files/${filename}` };
    },
  );
  assert.equal(photo.id, 94);
  assert.equal(writes.at(-1).params[1], 7);
  assert.equal(writes.at(-1).params[2], null);
  assert.equal(uploaded[0].mime, "image/webp");
  assert.equal(await appointmentsService.addPhotoForStore(
    31,
    9,
    { buffer: Buffer.from("image"), mimetype: "image/jpeg" },
    async () => ({ url: "unused" }),
  ), null);
});

test("valida tipo, limite, status e vínculo da foto removida", async () => {
  await assert.rejects(
    () => appointmentsService.addPhotoForStore(31, 7, { buffer: Buffer.from("x"), mimetype: "application/pdf" }, async () => ({ url: "x" })),
    { status: 400, code: "invalid_file" },
  );
  photosCount = 20;
  await assert.rejects(
    () => appointmentsService.addPhotoForStore(31, 7, { buffer: Buffer.from("x"), mimetype: "image/png" }, async () => ({ url: "x" })),
    { status: 409, code: "photo_limit" },
  );
  appointmentStatus = "cancelled";
  await assert.rejects(
    () => appointmentsService.addPhotoForStore(31, 7, { buffer: Buffer.from("x"), mimetype: "image/png" }, async () => ({ url: "x" })),
    { status: 409, code: "invalid_status" },
  );
  await appointmentsService.removePhotoForStore(31, 7, 94);
  assert.match(writes.at(-1).sql, /p\.appointment_id = \$2 AND p\.company_id = \$3/);
});

test("registra quem enviou pela loja quando a coluna de auditoria existe", async () => {
  const file = { buffer: Buffer.from("x"), mimetype: "image/jpeg" };
  const upload = async () => ({ url: "https://files/x.jpg" });
  // Sem usuário: nem consulta a coluna e mantém o INSERT original.
  await appointmentsService.addPhotoForStore(31, 7, file, upload);
  assert.doesNotMatch(writes.at(-1).sql, /uploaded_by_user_id/);
  uploaderColumn = true;
  await appointmentsService.addPhotoForStore(31, 7, file, upload, 55);
  assert.match(writes.at(-1).sql, /uploaded_by_user_id/);
  assert.equal(writes.at(-1).params[2], null);
  assert.equal(writes.at(-1).params[4], 55);
});
