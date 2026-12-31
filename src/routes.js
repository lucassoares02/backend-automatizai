const express = require("express");
const router = express.Router();
const user = require("../controllers/userController");
const login = require("../controllers/loginController");
const googleAuth = require("../controllers/googleAuthController");
const authMiddleware = require("../src/middlewares/middleware");
const { authorizeCompanyParam, authorizeCompanyBody, authorizeByLookup, authorizeByBodyLookup, requireSystemAdmin, requireSystemAdminUser, requireAdminUser } = require("../src/middlewares/authorize");
const rateLimit = require("../src/middlewares/rateLimit");
const mailer = require("../controllers/maillerController");
const register = require("../controllers/registerController");
const companies = require("../controllers/companiesController");
const account = require("../controllers/accountController");
const company_opening_hours = require("../controllers/company_opening_hoursController");
const menu_categories = require("../controllers/menu_categoriesController");
const menu_items = require("../controllers/menu_itemsController");
const companiessss = require("../controllers/companiessssController");
const company = require("../controllers/company_address_Controller");
const payment_methods = require("../controllers/payment_methodsController");
const connections = require("../controllers/connectionsController");
const adminFlows = require("../controllers/adminFlowsController");
const adminStores = require("../controllers/adminStoresController");
const adminCompaniesOverview = require("../controllers/adminCompaniesOverviewController");
const releases = require("../controllers/releasesController");
const aiIgnoredPhoneNumbers = require("../controllers/aiIgnoredPhoneNumbersController");
const additional_info = require("../controllers/additional_infoController");
const orders = require("../controllers/ordersController");
const uberDirect = require("../controllers/uberDirectController");
const clients = require("../controllers/clientsController");
const publicCtrl = require("../controllers/publicController");
const dashboard = require("../controllers/dashboardController");
const reports = require("../controllers/reportsController");
const atendimentoUso = require("../controllers/atendimentoUsoController");
const address = require("../controllers/addressController");
const promotions = require("../controllers/promotionsController");
const campaigns = require("../controllers/campaignsController");
const upsell = require("../controllers/upsellController");
const coupons = require("../controllers/couponsController");
const searchAnalytics = require("../controllers/searchAnalyticsController");
const orderMessages = require("../controllers/orderMessagesController");
const orderStatusNotifications = require("../controllers/orderStatusNotificationController");
const orderAutoAccept = require("../controllers/orderAutoAcceptController");
const productOptions = require("../controllers/productOptionsController");
const purchaseGoals = require("../controllers/purchaseGoalsController");
const technicalSheet = require("../controllers/technicalSheetController");
const customerTracking = require("../controllers/customerTrackingController");
const ifoodImport = require("../controllers/ifoodImportController");
const menuImport = require("../controllers/menuImportController");
const ifood = require("../controllers/ifoodController");
const deliveries = require("../controllers/deliveriesController");
const deliveryDrivers = require("../controllers/deliveryDriversController");
const professionals = require("../controllers/professionalsController");
const appointments = require("../controllers/appointmentsController");
const customerCredits = require("../controllers/customerCreditsController");
const professionalPortal = require("../controllers/professionalPortalController");
const stripe = require("../controllers/stripeController");
const pagarme = require("../controllers/pagarmeController");
const n8n = require("../controllers/n8nController");
const identity = require("../controllers/identityController");
const customerAccount = require("../controllers/customerAccountController");
const reviews = require("../controllers/reviewsController");
const subscriptions = require("../controllers/subscriptionsController");
const merchantNotifications = require("../controllers/merchantNotificationsController");
const pushTokens = require("../controllers/pushTokensController");
const ogPreview = require("../controllers/ogPreviewController");
const { customerAuth, optionalCustomerAuth } = require("./middlewares/customerAuth");

// ─── Rate limiters ───────────────────────────────────────────────────────────
// Estritos para autenticação/abuso; generosos para o fluxo público de pedidos
// (não afeta o volume normal). Ajuste os valores conforme telemetria de produção.
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, scope: "auth", message: "Muitas tentativas. Aguarde alguns minutos." });
const publicLimiter = rateLimit({ windowMs: 60 * 1000, max: 300, scope: "public" });
const googleLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, scope: "google" });
const menuImportLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 10, scope: "menu-import", message: "Muitas importações em sequência. Aguarde alguns minutos." });
const ifoodPreviewLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 10, scope: "ifood-preview", message: "Muitas consultas em sequência. Aguarde alguns minutos." });
const paymentLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 12, scope: "pagarme-payment", message: "Muitas tentativas de pagamento. Aguarde alguns minutos." });
const paymentMethodsLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 30, scope: "pagarme-methods", message: "Muitas tentativas. Aguarde alguns minutos." });

// ─── Autorização por objeto (resolve a empresa dona via id do recurso) ─────────
const authorizeOrder = authorizeByLookup("SELECT company_id FROM orders WHERE id = $1", "id");
const authorizeOrderByOrderId = authorizeByLookup("SELECT company_id FROM orders WHERE id = $1", "orderId");
const authorizeClient = authorizeByLookup("SELECT company_id FROM clients WHERE id = $1", "id");
const authorizePromotion = authorizeByLookup("SELECT company_id FROM promotions WHERE id = $1", "id");
const authorizeCampaign = authorizeByLookup("SELECT company_id FROM campaigns WHERE id = $1", "id");
const authorizeUpsell = authorizeByLookup("SELECT company_id FROM upsell_rules WHERE id = $1", "id");
const authorizeCoupon = authorizeByLookup("SELECT company_id FROM coupons WHERE id = $1", "id");
const authorizeGoal = authorizeByLookup("SELECT company_id FROM purchase_goals WHERE id = $1", "id");
const authorizeOptionGroup = authorizeByLookup("SELECT company_id FROM product_option_groups WHERE id = $1", "groupId");
const authorizeReview = authorizeByLookup("SELECT company_id FROM order_reviews WHERE id = $1", "id");
const authorizeDriver = authorizeByLookup("SELECT company_id FROM delivery_drivers WHERE id = $1", "id");
const authorizeMenuItem = authorizeByLookup("SELECT company_id FROM menu_items WHERE id = $1", "id");
const authorizeProfessional = authorizeByLookup("SELECT company_id FROM professionals WHERE id = $1", "id");
const authorizeAppointment = authorizeByLookup("SELECT company_id FROM appointments WHERE id = $1", "id");
const authorizeConnection = authorizeByLookup("SELECT company_id FROM connections WHERE id = $1", "id");
// instance_name não tem índice único: em caso de repetição, vale o registro mais antigo.
const authorizeConnectionInstance = authorizeByLookup(
  "SELECT company_id FROM connections WHERE instance_name = $1 ORDER BY id LIMIT 1",
  "instance",
);
const authorizeMenuCategory = authorizeByLookup("SELECT company_id FROM menu_categories WHERE id = $1", "id");
// PATCH /menu_items recebe o id no corpo.
const authorizeMenuItemBody = authorizeByBodyLookup("SELECT company_id FROM menu_items WHERE id = $1", "id");
const authorizeMenuItemByProductId = authorizeByLookup("SELECT company_id FROM menu_items WHERE id = $1", "productId");
const authorizePaymentMethod = authorizeByLookup("SELECT company_id FROM payment_methods WHERE id = $1", "id");
const authorizeAdditionalInfo = authorizeByLookup("SELECT company_id FROM additional_info WHERE id = $1", "id");
const authorizeOpeningHours = authorizeByLookup("SELECT company_id FROM company_opening_hours WHERE id = $1", "id");
const authorizeAiIgnoredPhoneNumber = authorizeByLookup(
  "SELECT company_id FROM ai_ignored_phone_numbers WHERE id = $1",
  "id",
);

// ─── Webhook (opt-in): exige um segredo só se EVOLUTION_WEBHOOK_TOKEN estiver
// configurado. Assim não quebra a integração atual até o Evolution ser ajustado.
const verifyWebhookToken = (req, res, next) => {
  const expected = process.env.EVOLUTION_WEBHOOK_TOKEN;
  if (!expected) return next(); // não configurado → mantém comportamento atual
  const got = req.headers["x-webhook-token"] || req.query.token;
  if (got !== expected) return res.status(401).json({ error: "unauthorized webhook" });
  next();
};

router.get("/", (req, res) => {
  res.send("API is running 🚀");
});

router.post("/signin", authLimiter, login.signin);
router.post("/auth/google", authLimiter, googleAuth.googleSignIn);

// USER
router.get("/users", authMiddleware, requireSystemAdmin, user.getAllUsers);
router.post("/users", authMiddleware, requireSystemAdminUser, user.createUser);

// SENHA POR E-MAIL — as duas rotas geram uma senha nova e enviam por e-mail.
// "Esqueci a senha": pública, só por e-mail, resposta genérica; template montado no servidor.
router.post("/send-email", authLimiter, mailer.sendEmail);
// "Enviar acesso": só admin; admin de conta só alcança usuários das empresas dele.
router.post("/users/:id/send-access", authMiddleware, requireAdminUser, mailer.sendAccess);

// Fluxo de cadastro (pré-login): permanece público, apenas rate-limited.
router.post("/register", authLimiter, register.create);
router.post("/companies/withoutid", authMiddleware, register.createCompaniesWithoutId);
router.post("/companies", authLimiter, register.createCompanies);
router.get("/cnpj/:cnpj", authLimiter, register.find);

router.get("/companies", authMiddleware, companies.find);
// Somente admin do sistema: lista todas as lojas para o switcher do header.
// Declarado antes de "/companies/:company" para não ser capturado pelo param.
router.get("/companies/all", authMiddleware, requireSystemAdmin, companies.findAll);
router.patch("/companies", authMiddleware, authorizeCompanyBody("id"), companies.update);
router.get("/companies/:companyId/open-status", authMiddleware, authorizeCompanyParam("companyId"), companies.getOpenStatus);
router.patch("/companies/:companyId/open-status", authMiddleware, authorizeCompanyParam("companyId"), companies.setOpenStatus);
router.patch("/companies/:companyId/onboarding-completed", authMiddleware, authorizeCompanyParam("companyId"), companies.markOnboardingCompleted);
router.patch("/companies/:companyId/setup-ready-seen", authMiddleware, authorizeCompanyParam("companyId"), companies.markSetupReadySeen);
router.get("/companies/:company", authMiddleware, authorizeCompanyParam("company"), companies.findId);
router.get("/providers/city/:company", authMiddleware, authorizeCompanyParam("company"), companies.findProvidersCity);

router.get("/account", authMiddleware, account.find);
router.patch("/account", authMiddleware, account.update);

//company_opening_hours
router.get("/company_opening_hours", authMiddleware, requireSystemAdmin, company_opening_hours.findAll);
router.get("/company_opening_hours/company/:id", authMiddleware, authorizeCompanyParam("id"), company_opening_hours.findByCompany);
router.get("/company_opening_hours/:id", authMiddleware, authorizeOpeningHours, company_opening_hours.find);
router.post("/company_opening_hours", authMiddleware, authorizeCompanyBody(), company_opening_hours.create);
router.patch("/company_opening_hours/:id", authMiddleware, authorizeOpeningHours, company_opening_hours.update);
router.delete("/company_opening_hours/:id", authMiddleware, authorizeOpeningHours, company_opening_hours.remove);

//menu_categories
router.get("/menu_categories", authMiddleware, requireSystemAdmin, menu_categories.findAll);
router.get("/menu_categories/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), menu_categories.findByCompany);
router.put("/menu_categories/company/:companyId/order", authMiddleware, authorizeCompanyParam("companyId"), menu_categories.reorder);
router.get("/menu_categories/:id", authMiddleware, authorizeMenuCategory, menu_categories.find);
router.post("/menu_categories", authMiddleware, authorizeCompanyBody(), menu_categories.create);
router.patch("/menu_categories/:id", authMiddleware, authorizeMenuCategory, menu_categories.update);
router.delete("/menu_categories/:id", authMiddleware, authorizeMenuCategory, menu_categories.remove);

//ifood import (preenchimento automático de cardápio)
// O preview dispara uma execução paga na Apify a cada chamada.
router.post("/ifood/import-preview", ifoodPreviewLimiter, authMiddleware, ifoodImport.importPreview);
// O campo precisa ser "companyId": o padrão checaria `company_id` primeiro, e o controller lê `companyId`.
router.post("/ifood/import", authMiddleware, authorizeCompanyBody("companyId"), ifoodImport.importMenu);

//importação de cardápio por arquivo (PDF/imagem) ou URL, processada pelo n8n
// O multer roda antes da autorização porque o company_id vem no corpo multipart.
router.post("/menu-import", menuImportLimiter, authMiddleware, menuImport.upload, authorizeCompanyBody("company_id"), menuImport.importMenu);
// Andamento da leitura iniciada com `async=true` (o controller confere o vínculo com a empresa do job).
router.get("/menu-import/jobs/:jobId", authMiddleware, menuImport.getJob);
// Grava o pacote conferido na prévia (sem chamar a IA de novo).
router.post("/menu-import/confirm", authMiddleware, authorizeCompanyBody("company_id"), menuImport.confirmImport);

//ifood integração oficial (API de parceiros — perfil, produtos, pedidos)
router.get("/ifood/merchant/:companyId", authMiddleware, authorizeCompanyParam("companyId"), ifood.getMerchant);
router.post("/ifood/merchant", authMiddleware, authorizeCompanyBody(), ifood.saveMerchant);
router.get("/ifood/consult/:companyId", authMiddleware, authorizeCompanyParam("companyId"), ifood.consult);
router.get(
  "/ifood/product/:companyId/:itemId",
  authMiddleware,
  authorizeCompanyParam("companyId"),
  ifood.getProductDetails,
);

//menu_items
router.get("/menu_items", authMiddleware, requireSystemAdmin, menu_items.findAll);
router.get("/menu_items/company/:id", authMiddleware, authorizeCompanyParam("id"), menu_items.findByCompany);
router.get("/menu_items/:id", authMiddleware, authorizeMenuItem, menu_items.find);
router.post("/menu_items/upload-image", authMiddleware, menu_items.upload.single("image"), menu_items.uploadImage);
router.post("/menu_items", authMiddleware, authorizeCompanyBody(), menu_items.create);
router.patch("/menu_items", authMiddleware, authorizeMenuItemBody, menu_items.update);
router.delete("/menu_items/:id", authMiddleware, authorizeMenuItem, menu_items.remove);
router.post("/menu_items/:id/duplicate", authMiddleware, authorizeMenuItem, menu_items.duplicate);
// Ficha técnica (matérias-primas, rendimento e custo por porção) do produto.
router.get("/menu_items/:id/technical-sheet", authMiddleware, authorizeMenuItem, technicalSheet.find);
router.put("/menu_items/:id/technical-sheet", authMiddleware, authorizeMenuItem, technicalSheet.save);

router.get("/company/address/:id", authMiddleware, authorizeCompanyParam("id"), company.find);
router.patch("/company/address", authMiddleware, authorizeCompanyBody("company_id"), company.update);

//companiessss
router.get("/companiessss", authMiddleware, requireSystemAdmin, companiessss.findAll);
router.get("/companiessss/:id", authMiddleware, authorizeCompanyParam("id"), companiessss.find);
router.post("/companiessss/upload-image", authMiddleware, companiessss.upload.single("image"), companiessss.uploadImage);
// A empresa criada aqui não fica vinculada a ninguém; o cadastro pelo portal usa POST /companies/withoutid.
router.post("/companiessss", authMiddleware, requireSystemAdmin, companiessss.create);
router.patch("/companiessss", authMiddleware, authorizeCompanyBody("id"), companiessss.update);
router.delete("/companiessss/:id", authMiddleware, authorizeCompanyParam("id"), companiessss.remove);

//payment_methods
router.get("/payment_methods", authMiddleware, requireSystemAdmin, payment_methods.findAll);
router.get("/payment_methods/:id", authMiddleware, authorizePaymentMethod, payment_methods.find);
router.get("/payment_methods/company/:id", authMiddleware, authorizeCompanyParam("id"), payment_methods.findByCompany);
router.post("/payment_methods", authMiddleware, authorizeCompanyBody(), payment_methods.create);
router.patch("/payment_methods/:id", authMiddleware, authorizePaymentMethod, payment_methods.update);
router.delete("/payment_methods/:id", authMiddleware, authorizePaymentMethod, payment_methods.remove);

//connections
router.post("/connections/webhook", verifyWebhookToken, connections.webhook); // chamado pela Evolution API
router.get("/connections/all/:company", authMiddleware, authorizeCompanyParam("company"), connections.findAll);
router.get("/connections/qrcode/:instance", authMiddleware, authorizeConnectionInstance, connections.getQrCode);
router.get("/connections/test/:instance", authMiddleware, authorizeConnectionInstance, connections.testConnection);
router.get("/connections/status/:instance", authMiddleware, authorizeConnectionInstance, connections.getStatus);
router.get(
  "/connections/ignored-numbers/company/:companyId",
  authMiddleware,
  authorizeCompanyParam("companyId"),
  aiIgnoredPhoneNumbers.findAllByCompany,
);
router.post(
  "/connections/ignored-numbers",
  authMiddleware,
  authorizeCompanyBody("company_id"),
  aiIgnoredPhoneNumbers.create,
);
router.delete(
  "/connections/ignored-numbers/:id",
  authMiddleware,
  authorizeAiIgnoredPhoneNumber,
  aiIgnoredPhoneNumbers.remove,
);
router.get("/connections/:id", authMiddleware, authorizeConnection, connections.find);
// A criação de conexão envia o id da empresa na chave `company` (não `company_id`).
router.post("/connections", authMiddleware, authorizeCompanyBody("company"), connections.create);
router.patch("/connections/:id", authMiddleware, authorizeConnection, connections.update);
router.post("/connections/:id/update-workflow", authMiddleware, authorizeConnection, connections.updateWorkflow);
router.delete("/connections/:id/:instance", authMiddleware, authorizeConnection, connections.remove);
// Somente admin do sistema (usuário, não API Key): recria o fluxo de TODAS as
// conexões a partir do fluxo principal (template do n8n).
router.post("/admin/flows/update-all", authMiddleware, requireSystemAdminUser, adminFlows.updateAll);
// Somente admin do sistema (usuário, não API Key): lista todas as lojas e gerencia
// quais usuários já cadastrados gerenciam cada uma (tabela user_companies).
router.get("/admin/stores", authMiddleware, requireSystemAdminUser, adminStores.listStores);
router.get("/admin/stores/:companyId/users", authMiddleware, requireSystemAdminUser, adminStores.listStoreUsers);
router.post("/admin/stores/:companyId/users", authMiddleware, requireSystemAdminUser, adminStores.linkUser);
router.delete("/admin/stores/:companyId/users/:userId", authMiddleware, requireSystemAdminUser, adminStores.unlinkUser);
// Exclusão completa da loja (body { confirm_name } com o nome exato da loja).
router.delete("/admin/stores/:companyId", authMiddleware, requireSystemAdminUser, adminStores.deleteStore);
// Somente admin do sistema (usuário, não API Key): cadastro de todos os usuários
// ativos com as empresas vinculadas (somente leitura).
router.get("/admin/users", authMiddleware, requireSystemAdminUser, adminStores.listActiveUsers);
// Exclui só a conta do usuário; empresas e dados delas permanecem.
router.delete("/admin/users/:userId", authMiddleware, requireSystemAdminUser, adminStores.deleteUser);
// Somente admin do sistema (usuário, não API Key): faturamento e pedidos de todas
// as empresas no período (?from=YYYY-MM-DD&to=YYYY-MM-DD; sem datas = histórico).
router.get("/admin/companies/overview", authMiddleware, requireSystemAdminUser, adminCompaniesOverview.list);
router.get("/admin/companies/:companyId/overview", authMiddleware, requireSystemAdminUser, adminCompaniesOverview.detail);
// Somente admin do sistema (usuário, não API Key): releases do sistema (o que foi
// implementado). As automáticas vêm de api/releases/releases.json.
router.get("/admin/releases", authMiddleware, requireSystemAdminUser, releases.list);
router.post("/admin/releases", authMiddleware, requireSystemAdminUser, releases.create);
router.post("/admin/releases/upload-image", authMiddleware, requireSystemAdminUser, releases.upload.single("image"), releases.uploadImage);
router.patch("/admin/releases/:id", authMiddleware, requireSystemAdminUser, releases.update);
router.post("/admin/releases/:id/send-to-customers", authMiddleware, requireSystemAdminUser, releases.sendToCustomers);
router.delete("/admin/releases/:id", authMiddleware, requireSystemAdminUser, releases.remove);
router.post("/search-address", authMiddleware, connections.searchAddress);

//additional_info
router.get("/additional_info/company/:id", authMiddleware, authorizeCompanyParam("id"), additional_info.findAll);
router.get("/additional_info/:id", authMiddleware, authorizeAdditionalInfo, additional_info.find);
router.post("/additional_info", authMiddleware, authorizeCompanyBody(), additional_info.create);
router.patch("/additional_info/:id", authMiddleware, authorizeAdditionalInfo, additional_info.update);
router.delete("/additional_info/:id", authMiddleware, authorizeAdditionalInfo, additional_info.remove);

//clients
router.get("/clients/company/:id/summary", authMiddleware, authorizeCompanyParam("id"), clients.getSummary);
router.get("/clients/company/:id/map", authMiddleware, authorizeCompanyParam("id"), clients.findMapPoints);
router.get("/clients/company/:id", authMiddleware, authorizeCompanyParam("id"), clients.findAllWithStats);
router.get("/clients/:id/details", authMiddleware, authorizeClient, clients.getDetails);
router.post("/clients/:id/bio-profile", authMiddleware, authorizeClient, clients.bioProfile);
router.get("/clients/:id", authMiddleware, authorizeClient, clients.find);
router.post("/clients", authMiddleware, authorizeCompanyBody(), clients.create);
router.patch("/clients/:id", authMiddleware, authorizeClient, clients.update);
router.delete("/clients/:id", authMiddleware, authorizeClient, clients.remove);

// push (app mobile / Firebase): aparelho da empresa ativa
router.post("/push-tokens", authMiddleware, authorizeCompanyBody(), pushTokens.register);
router.post("/push-tokens/unregister", publicLimiter, pushTokens.unregister);

// order messages (admin)
router.get("/order-messages/unread/:companyId", authMiddleware, authorizeCompanyParam("companyId"), orderMessages.unreadByCompany);
router.get("/orders/:orderId/messages", authMiddleware, authorizeOrderByOrderId, orderMessages.adminList);
router.post("/orders/:orderId/messages", authMiddleware, authorizeOrderByOrderId, orderMessages.adminSend);
router.patch("/orders/:orderId/messages/read", authMiddleware, authorizeOrderByOrderId, orderMessages.markRead);

//orders
router.get("/orders/unseen/:id", authMiddleware, authorizeCompanyParam("id"), orders.unseenCountByCompany);
router.patch("/orders/company/:id/seen", authMiddleware, authorizeCompanyParam("id"), orders.markCompanyOrdersViewed);
router.patch("/orders/:id/seen", authMiddleware, authorizeOrder, orders.markOrderViewed);
router.get("/orders/company/:id", authMiddleware, authorizeCompanyParam("id"), orders.findByCompany);
router.get("/orders/today/:id", authMiddleware, authorizeCompanyParam("id"), orders.findTodayByCompany);
router.get("/orders/summary/:id", authMiddleware, authorizeCompanyParam("id"), orders.summarize);
// Formas de pagamento online (Pagar.me) disponíveis no "Novo pedido" do painel.
router.get("/orders/online-payment-options/:id", authMiddleware, authorizeCompanyParam("id"), orders.onlinePaymentOptions);
router.get("/orders/:id", authMiddleware, authorizeOrder, orders.find);
router.post("/orders", authMiddleware, authorizeCompanyBody(), orders.create);
// Cria/edita pedido a partir de { order, company_id, client_id?, items:[{id,quantity}] }.
// Consumido pelo n8n (x-api-key). authorizeCompanyBody libera serviço e valida o
// vínculo da empresa para usuários JWT.
router.post("/orders/upsert", authMiddleware, authorizeCompanyBody(), orders.upsert);
// Orçamento/preview: calcula os valores de { company_id, items:[{id,quantity}] }
// sem gravar nada no banco. Mesmo esquema de auth do upsert.
router.post("/orders/quote", authMiddleware, authorizeCompanyBody(), orders.quote);
// Apenas cota o valor: esta rota não cria nem solicita uma corrida.
router.post(
  "/orders/:id/delivery-quote",
  authMiddleware,
  requireAdminUser,
  authorizeOrder,
  uberDirect.quoteOrderDelivery,
);
router.patch("/orders/:id/status", authMiddleware, authorizeOrder, orders.updateStatus);
// pedido de serviço: agendamento do pedido e "não compareceu"
router.get("/orders/:id/appointment", authMiddleware, authorizeOrder, appointments.findByOrder);
router.patch("/orders/:id/no-show", authMiddleware, authorizeOrder, appointments.noShow);
router.delete("/orders/:id/no-show", authMiddleware, authorizeOrder, appointments.undoNoShow);
// Crédito por falta (não comparecimento): política da loja, créditos e ajustes.
const authorizeCustomerCredit = authorizeByLookup("SELECT company_id FROM customer_credits WHERE id = $1", "id");
router.get("/no-show-policy/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), customerCredits.getPolicy);
router.put("/no-show-policy", authMiddleware, authorizeCompanyBody(), customerCredits.updatePolicy);
router.get("/customer-credits/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), customerCredits.listForCompany);
router.get("/customer-credits/:id", authMiddleware, authorizeCustomerCredit, customerCredits.getForCompany);
router.patch("/customer-credits/:id", authMiddleware, authorizeCustomerCredit, customerCredits.adjust);
router.post("/customer-credits/:id/refund", authMiddleware, authorizeCustomerCredit, customerCredits.refundForCompany);
router.patch(
  "/orders/:id/delivery-fee-agreement",
  authMiddleware,
  authorizeOrder,
  orders.confirmDeliveryFeeAgreement,
);
router.delete("/orders/:id", authMiddleware, authorizeOrder, orders.remove);

// order status notifications — config por etapa de notificação via WhatsApp/n8n
router.get(
  "/order-status-notifications/company/:companyId",
  authMiddleware,
  authorizeCompanyParam("companyId"),
  orderStatusNotifications.findByCompany,
);
router.put(
  "/order-status-notifications",
  authMiddleware,
  authorizeCompanyBody(),
  orderStatusNotifications.upsert,
);

// order auto-accept — aceite automático (pedido pago online / dinheiro)
router.get(
  "/order-auto-accept/company/:companyId",
  authMiddleware,
  authorizeCompanyParam("companyId"),
  orderAutoAccept.getSettings,
);
router.put(
  "/order-auto-accept",
  authMiddleware,
  authorizeCompanyBody(),
  orderAutoAccept.updateSettings,
);

// deliveries — gestão inteligente de entregas (pedidos em rota + rotas otimizadas)
router.get("/deliveries/active/:companyId", authMiddleware, authorizeCompanyParam("companyId"), deliveries.getActive);
router.post("/deliveries/routes", authMiddleware, authorizeCompanyBody(), deliveries.createRoute);
router.get("/deliveries/routes/:companyId", authMiddleware, authorizeCompanyParam("companyId"), deliveries.listRoutes);

// delivery drivers — motoboys (CRUD)
router.get("/delivery-drivers/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), deliveryDrivers.findByCompany);
router.post("/delivery-drivers", authMiddleware, authorizeCompanyBody(), deliveryDrivers.create);
router.put("/delivery-drivers/:id", authMiddleware, authorizeDriver, deliveryDrivers.update);
router.patch("/delivery-drivers/:id", authMiddleware, authorizeDriver, deliveryDrivers.update);
router.delete("/delivery-drivers/:id", authMiddleware, authorizeDriver, deliveryDrivers.remove);

// professionals — quem executa os serviços do catálogo (cadastro, serviços, jornada, folgas)
router.get("/professionals/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), professionals.findByCompany);
router.post("/professionals", authMiddleware, authorizeCompanyBody(), professionals.create);
router.get("/professionals/:id", authMiddleware, authorizeProfessional, professionals.find);
router.patch("/professionals/:id", authMiddleware, authorizeProfessional, professionals.update);
router.delete("/professionals/:id", authMiddleware, authorizeProfessional, professionals.remove);
router.post("/professionals/:id/public-token", authMiddleware, authorizeProfessional, professionals.regeneratePublicToken);
router.patch("/professionals/:id/services/:menuItemId", authMiddleware, authorizeProfessional, professionals.updateServiceOverride);
router.get("/professionals/:id/time-off", authMiddleware, authorizeProfessional, professionals.listTimeOff);
router.post("/professionals/:id/time-off", authMiddleware, authorizeProfessional, professionals.addTimeOff);
router.delete("/professionals/:id/time-off/:timeOffId", authMiddleware, authorizeProfessional, professionals.removeTimeOff);

// appointments — agenda do painel (dia/semana), encaixe e remarcação pela loja
router.get("/appointments/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), appointments.listAgenda);
router.get("/appointments/company/:companyId/availability", authMiddleware, authorizeCompanyParam("companyId"), appointments.availability);
router.post("/appointments", authMiddleware, authorizeCompanyBody(), appointments.create);
router.patch("/appointments/:id/reschedule", authMiddleware, authorizeAppointment, appointments.reschedule);
router.patch("/appointments/:id/reopen", authMiddleware, authorizeAppointment, appointments.reopen);
router.post("/appointments/:id/photos", authMiddleware, authorizeAppointment, professionalPortal.upload.single("image"), appointments.addPhoto);
router.delete("/appointments/:id/photos/:photoId", authMiddleware, authorizeAppointment, appointments.removePhoto);
router.get("/appointments/:id/professionals", authMiddleware, authorizeAppointment, appointments.professionalOptions);

//dashboard (aggregated executive view)
router.get("/dashboard/:companyId", authMiddleware, authorizeCompanyParam("companyId"), dashboard.getDashboard);

//reports (relatório operacional por período)
router.get("/reports/:companyId/services", authMiddleware, authorizeCompanyParam("companyId"), reports.getServicesReport);
router.get("/reports/:companyId", authMiddleware, authorizeCompanyParam("companyId"), reports.getReport);

//atendimento (Custo de IA: uso e custo do Arbian no WhatsApp; só admin do sistema; empresa validada no controller)
router.get("/atendimento/uso", authMiddleware, requireSystemAdmin, atendimentoUso.getUsage);
// dados brutos (ai_usage_turns com tokens); só admin do sistema, conferido no controller
router.get("/atendimento/uso/brutos", authMiddleware, atendimentoUso.getRawUsage);

// promotions / combos
router.get("/promotions/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), promotions.findByCompany);
router.post("/promotions", authMiddleware, authorizeCompanyBody(), promotions.create);
router.patch("/promotions/:id", authMiddleware, authorizePromotion, promotions.update);
router.patch("/promotions/:id/status", authMiddleware, authorizePromotion, promotions.toggleStatus);
router.delete("/promotions/:id", authMiddleware, authorizePromotion, promotions.remove);

// campaigns (marketing via IA/n8n)
router.post("/campaigns/webhook/report", campaigns.webhookReport); // callback do n8n (Basic Auth no controller)
router.post("/campaigns/company/:companyId/suggestion", authMiddleware, authorizeCompanyParam("companyId"), campaigns.suggest);
router.get("/campaigns/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), campaigns.findByCompany);
router.get("/campaigns/company/:companyId/audience-preview", authMiddleware, authorizeCompanyParam("companyId"), campaigns.audiencePreview);
router.get("/campaigns/:id/results", authMiddleware, authorizeCampaign, campaigns.results);
router.get("/campaigns/:id", authMiddleware, authorizeCampaign, campaigns.find);
router.post("/campaigns", authMiddleware, authorizeCompanyBody(), campaigns.create);
router.patch("/campaigns/:id", authMiddleware, authorizeCampaign, campaigns.update);
router.post("/campaigns/:id/dispatch", authMiddleware, authorizeCampaign, campaigns.dispatch);
router.delete("/campaigns/:id", authMiddleware, authorizeCampaign, campaigns.remove);

// reviews (avaliações do pedido) — painel (Marketing → Avaliações)
router.get("/reviews/company/:companyId/summary", authMiddleware, authorizeCompanyParam("companyId"), reviews.summary);
router.get("/reviews/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), reviews.findByCompany);
router.post("/reviews/:id/respond", authMiddleware, authorizeReview, reviews.respond);

// upsell rules (authenticated)
router.get("/upsell/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), upsell.findByCompany);
router.post("/upsell", authMiddleware, authorizeCompanyBody(), upsell.create);
router.patch("/upsell/:id", authMiddleware, authorizeUpsell, upsell.update);
router.patch("/upsell/:id/status", authMiddleware, authorizeUpsell, upsell.toggleStatus);
router.post("/upsell/:id/duplicate", authMiddleware, authorizeUpsell, upsell.duplicate);
router.delete("/upsell/:id", authMiddleware, authorizeUpsell, upsell.remove);

// upsell public — no auth
router.get("/public/upsell/suggestions", publicLimiter, upsell.getSuggestions);

// coupons (authenticated)
router.get("/coupons/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), coupons.findByCompany);
router.get("/coupons/:id/redemptions", authMiddleware, authorizeCoupon, coupons.redemptions);
router.post("/coupons", authMiddleware, authorizeCompanyBody(), coupons.create);
router.patch("/coupons/:id", authMiddleware, authorizeCoupon, coupons.update);
router.patch("/coupons/:id/status", authMiddleware, authorizeCoupon, coupons.toggleStatus);
router.delete("/coupons/:id", authMiddleware, authorizeCoupon, coupons.remove);

// coupons public — validação do código (sem auth)
router.post("/public/coupons/validate", publicLimiter, coupons.publicValidate);

// search analytics — public ingest (no auth), report endpoints (auth)
router.post("/public/search-analytics", publicLimiter, searchAnalytics.track);
router.get("/search-analytics/top-terms/:companyId", authMiddleware, authorizeCompanyParam("companyId"), searchAnalytics.topTerms);
router.get("/search-analytics/top-products/:companyId", authMiddleware, authorizeCompanyParam("companyId"), searchAnalytics.topProducts);
router.get("/search-analytics/no-results/:companyId", authMiddleware, authorizeCompanyParam("companyId"), searchAnalytics.noResults);

// address (Google Places autocomplete/details — público, rate-limited p/ proteger cota)
router.get("/address/autocomplete", googleLimiter, address.autocomplete);
router.get("/address/details/:placeId", googleLimiter, address.details);

// ─── Identidade de cliente (camada global) ────────────────────────────────────
// Resolução de identidade para o n8n (aceita service key `x-api-key` via authMiddleware).
router.post("/identity/resolve", authMiddleware, authorizeCompanyBody(), identity.resolve);
// Endereços salvos do usuário (público — prova de posse via telefone, rate-limited).
router.get("/public/addresses", publicLimiter, identity.listAddresses);
router.post("/public/addresses", publicLimiter, identity.createAddress);
router.patch("/public/addresses/:id", publicLimiter, identity.updateAddress);
router.delete("/public/addresses/:id", publicLimiter, identity.deleteAddress);

// order messages (public — phone-verified)
router.get("/public/orders/:orderId/messages", publicLimiter, orderMessages.publicList);
router.post("/public/orders/:orderId/messages", publicLimiter, orderMessages.publicSend);
router.post("/public/orders/:orderId/messages/photo", publicLimiter, orderMessages.upload.single("image"), orderMessages.publicUploadPhoto);

// product options / additionals
router.post("/product-options/upload-item-image", authMiddleware, productOptions.upload.single("image"), productOptions.uploadImage);
router.get("/product-options/product/:productId", authMiddleware, authorizeMenuItemByProductId, productOptions.findByProduct);
router.post("/product-options", authMiddleware, authorizeCompanyBody(), productOptions.create);
router.patch("/product-options/reorder/:productId", authMiddleware, authorizeMenuItemByProductId, productOptions.reorder);
router.patch("/product-options/:groupId", authMiddleware, authorizeOptionGroup, productOptions.update);
router.delete("/product-options/:groupId", authMiddleware, authorizeOptionGroup, productOptions.remove);
router.get("/public/product-options/:productId", publicLimiter, productOptions.publicFindByProduct);

// purchase goals (objetivo de compra)
router.get("/purchase-goals/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), purchaseGoals.findByCompany);
router.post("/purchase-goals", authMiddleware, authorizeCompanyBody(), purchaseGoals.create);
router.patch("/purchase-goals/:id/status", authMiddleware, authorizeGoal, purchaseGoals.setStatus);
router.patch("/purchase-goals/:id", authMiddleware, authorizeGoal, purchaseGoals.update);
router.delete("/purchase-goals/:id", authMiddleware, authorizeGoal, purchaseGoals.remove);
router.post("/public/purchase-goals/suggest", publicLimiter, purchaseGoals.publicSuggest);

// Preview de link (Open Graph): index.html do portal com nome/descrição/logo da
// loja. Chamado pelo nginx em `/`, `/index.html` e rotas do app (ver services/ogPreviewService.js).
router.get("/og/index-html", publicLimiter, ogPreview.render);

// public ordering (no auth) — FLUXO CRÍTICO DE PEDIDOS: mantido público.
router.get("/public/restaurants", publicLimiter, publicCtrl.listRestaurants);
router.get("/public/company/:companyId", publicLimiter, optionalCustomerAuth, publicCtrl.getCompanyMenu);
router.get("/public/delivery-fee", publicLimiter, publicCtrl.calculateDeliveryFee);

// Conta do consumidor. JWT e escopo são separados do painel administrativo;
// histórico e cartões nunca usam telefone como prova de identidade.
router.post("/public/customer-auth/google", authLimiter, customerAccount.googleSignIn);
router.post("/public/customer-auth/email", authLimiter, customerAccount.emailSignIn);
router.post("/public/customer-auth/register/start", authLimiter, customerAccount.startRegistration);
router.post("/public/customer-auth/register/verify", authLimiter, customerAccount.verifyRegistration);
router.get("/public/customer-account/me", customerAuth, customerAccount.me);
router.get("/public/customer-account/orders", customerAuth, customerAccount.orders);
router.get("/public/customer-account/payment-methods", customerAuth, customerAccount.paymentMethods);
router.post("/public/customer-account/payment-methods", paymentMethodsLimiter, customerAuth, customerAccount.createPaymentMethod);
router.patch("/public/customer-account/payment-methods/:id/default", customerAuth, customerAccount.setDefaultPaymentMethod);
router.delete("/public/customer-account/payment-methods/:id", customerAuth, customerAccount.deletePaymentMethod);
// Assinaturas do cliente (conta autenticada e verificada por Google/e-mail).
router.get("/public/customer-account/subscriptions", paymentMethodsLimiter, customerAuth, subscriptions.listMine);
router.get("/public/customer-account/subscriptions/:id", paymentMethodsLimiter, customerAuth, subscriptions.getMine);
router.post("/public/customer-account/subscriptions", paymentLimiter, customerAuth, subscriptions.subscribe);
router.patch("/public/customer-account/subscriptions/:id/card", paymentLimiter, customerAuth, subscriptions.changeCard);
router.post("/public/customer-account/subscriptions/:id/cancel", paymentMethodsLimiter, customerAuth, subscriptions.cancelMine);
router.get("/public/customer-account/subscriptions/:id/booking-preview", paymentMethodsLimiter, customerAuth, subscriptions.bookingPreview);
// Página pública do motoboy (link/QR): entregas + rota + link do Maps. Sem auth.
router.get("/public/delivery-routes/:token/driver-routes", publicLimiter, deliveries.getPublicDriverRoutes);
router.get("/public/delivery-routes/:token", publicLimiter, deliveries.getPublicRoute);
router.patch("/public/delivery-routes/:token/orders/:orderId/delivered", publicLimiter, deliveries.confirmPublicStopDelivery);
router.patch("/public/delivery-routes/:token/orders/:orderId/return-to-route", publicLimiter, deliveries.returnPublicStopToRoute);
// Página pública do profissional (link/QR): só os próprios clientes + ações e fotos. Sem auth.
router.get("/public/professionals/:token/appointments", publicLimiter, professionalPortal.listAppointments);
router.patch("/public/professionals/:token/appointments/:appointmentId/start", publicLimiter, professionalPortal.start);
router.patch("/public/professionals/:token/appointments/:appointmentId/complete", publicLimiter, professionalPortal.complete);
router.patch("/public/professionals/:token/appointments/:appointmentId/no-show", publicLimiter, professionalPortal.noShow);
router.patch("/public/professionals/:token/appointments/:appointmentId/reopen", publicLimiter, professionalPortal.reopen);
router.post("/public/professionals/:token/appointments/:appointmentId/photos", publicLimiter, professionalPortal.upload.single("image"), professionalPortal.addPhoto);
router.delete("/public/professionals/:token/appointments/:appointmentId/photos/:photoId", publicLimiter, professionalPortal.removePhoto);
router.get("/public/client", publicLimiter, publicCtrl.findClientByPhone);
router.post("/public/clients", publicLimiter, optionalCustomerAuth, publicCtrl.createClient);
router.patch("/public/clients/:id", publicLimiter, publicCtrl.updateClient);
router.post("/public/orders", publicLimiter, optionalCustomerAuth, publicCtrl.createOrder);
// serviços com agendamento — horários livres, reserva (pedido de serviço) e remarcação
router.get("/public/company/:companyId/services/:serviceId/availability", publicLimiter, publicCtrl.serviceAvailability);
router.post("/public/bookings", publicLimiter, optionalCustomerAuth, publicCtrl.createBooking);
router.post("/public/orders/:id/reschedule", publicLimiter, publicCtrl.rescheduleAppointment);
// Crédito por falta — posse pelo link (token UUID) ou id do cliente + telefone.
router.get("/public/credits/:token", publicLimiter, customerCredits.getPublic);
router.post("/public/credits/:token/refund", paymentLimiter, customerCredits.requestPublicRefund);
router.get("/public/company/:companyId/credits", publicLimiter, customerCredits.availableForClient);
router.patch("/public/orders/:id/online-payment-method", paymentMethodsLimiter, publicCtrl.changeOnlinePaymentMethod);
router.post(
  "/public/orders/:id/payment-session",
  paymentMethodsLimiter,
  optionalCustomerAuth,
  publicCtrl.createOrderPaymentSession,
);
router.get("/public/orders", publicLimiter, publicCtrl.listOrdersByPhone);
router.get("/public/orders/:id/reorder", publicLimiter, publicCtrl.reorder);
router.get("/public/orders/:id", publicLimiter, publicCtrl.getOrder);
router.post("/public/orders/:id/cancel", publicLimiter, publicCtrl.cancelOrder);
// Avaliação do pedido concluído (nota 1-5 + mensagem). UUID dispensa telefone.
router.post("/public/orders/:id/review", publicLimiter, publicCtrl.submitReview);

// customer tracking — público (fire-and-forget) e admin (com auth)
router.post("/public/customer-tracking/session", publicLimiter, customerTracking.upsertSession);
router.post("/public/customer-tracking/location", publicLimiter, customerTracking.updateLocation);
router.post("/public/customer-tracking/order", publicLimiter, customerTracking.attachOrder);
router.post("/public/customer-tracking/event", publicLimiter, customerTracking.trackEvent);
router.get("/customer-tracking/company/:companyId/sessions", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.listSessions);
router.get("/customer-tracking/company/:companyId/session/:sessionId", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.getSessionDetails);
router.get("/customer-tracking/company/:companyId/map", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.listMapPoints);
router.get("/customer-tracking/company/:companyId/metrics", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.getMetrics);
router.get("/customer-tracking/company/:companyId/session/:sessionId/events", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.listSessionEvents);
router.post("/customer-tracking/company/:companyId/session/:sessionId/abandonment", authMiddleware, authorizeCompanyParam("companyId"), customerTracking.notifyAbandonment);

// ─── Stripe (pagamentos online — contas conectadas) ───────────────────────────
// Comerciante (autenticado): onboarding Connect + status da conta.
router.post("/stripe/connect", authMiddleware, authorizeCompanyBody(), stripe.connect);
router.get("/stripe/status/:companyId", authMiddleware, authorizeCompanyParam("companyId"), stripe.status);
// Cliente (público, rate-limited): cria a sessão de checkout de um pedido.
router.post("/public/stripe/checkout", publicLimiter, stripe.createCheckout);
// Pagamento embutido (Payment Element) — cliente paga sem sair da plataforma.
router.post("/public/stripe/payment-intent", publicLimiter, stripe.createPaymentIntent);
// Webhook Stripe (sem auth; assinatura verificada no controller; corpo RAW em index.js).
router.post("/stripe/webhook", stripe.webhook);

// ─── Pagar.me (pagamentos online — recebedores + split) ───────────────────────
// Comerciante (autenticado): onboarding do recebedor + KYC + status.
router.post("/pagarme/connect", authMiddleware, authorizeCompanyBody(), pagarme.connect);
router.post("/pagarme/kyc", authMiddleware, authorizeCompanyBody(), pagarme.kyc);
router.get("/pagarme/status/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.status);
router.get("/pagarme/recipient/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.recipient);
router.patch("/pagarme/transfer-settings", authMiddleware, authorizeCompanyBody(), pagarme.updateTransferSettings);
// Formas online aceitas pela loja (Pix / cartão) — controle interno do Arbian.
router.get("/pagarme/accepted-methods/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.acceptedMethods);
router.patch("/pagarme/accepted-methods", authMiddleware, authorizeCompanyBody(), pagarme.updateAcceptedMethods);
router.get("/pagarme/payments/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.payments);
router.get("/pagarme/financial-dashboard/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.financialDashboard);
router.get("/pagarme/fee-profile", authMiddleware, pagarme.feeProfile);
router.get("/pagarme/subscription-fee-profile", authMiddleware, pagarme.subscriptionFeeProfile);
router.get("/pagarme/balance/:companyId", authMiddleware, authorizeCompanyParam("companyId"), pagarme.balance);
router.post("/pagarme/withdraw", authMiddleware, authorizeCompanyBody(), pagarme.withdraw);
// Assinantes da loja (comerciante). Cancelar exige vínculo com a empresa dona.
const authorizeSubscription = authorizeByLookup("SELECT company_id FROM customer_subscriptions WHERE id = $1", "id");
const authorizeMerchantNotification = authorizeByLookup("SELECT company_id FROM merchant_notifications WHERE id = $1", "id");
router.get("/merchant-notifications/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), merchantNotifications.list);
router.patch("/merchant-notifications/:id/read", authMiddleware, authorizeMerchantNotification, merchantNotifications.markRead);
router.get("/subscriptions/company/:companyId", authMiddleware, authorizeCompanyParam("companyId"), subscriptions.listForCompany);
router.get("/subscriptions/:id", authMiddleware, authorizeSubscription, subscriptions.getForCompany);
router.post("/subscriptions/:id/cancel", authMiddleware, authorizeSubscription, subscriptions.cancelForCompany);
// Cliente (público, rate-limited): pagamento embutido (cartão via token / PIX).
router.get("/public/pagarme/3ds-token", paymentMethodsLimiter, pagarme.threeDsToken);
router.post("/public/pagarme/card", paymentLimiter, pagarme.payCard);
router.post("/public/pagarme/pix", paymentLimiter, pagarme.payPix);
// Métodos salvos exigem sessão curta vinculada ao pedido; não aceitam telefone.
router.get("/public/pagarme/cards", paymentMethodsLimiter, pagarme.listCards);
router.delete("/public/pagarme/cards/:id", paymentMethodsLimiter, pagarme.deleteCard);
// Webhook Pagar.me (sem auth JWT; Basic auth verificado no controller).
router.post("/pagarme/webhook", pagarme.webhook);

// ─── n8n (consumo pelo n8n via API Key de serviço `x-api-key`) ────────────────
// authMiddleware aceita a service key; authorizeCompanyParam é bypassado para o
// principal de serviço e restringe usuários JWT à própria empresa.
router.get("/n8n/company/:companyId/daily-summary", authMiddleware, authorizeCompanyParam("companyId"), n8n.dailySummary);
// Agendamento de serviços pela IA de atendimento (WhatsApp). A disponibilidade
// segue as regras do site (antecedência/janela) e a reserva nasce Pendente com
// pagamento no local. Remarcar/cancelar: POST /public/orders/:id/reschedule e
// /public/orders/:id/cancel (com o telefone do cliente).
router.get("/n8n/company/:companyId/services", authMiddleware, authorizeCompanyParam("companyId"), appointments.aiServices);
router.get("/n8n/company/:companyId/services/:serviceId/availability", authMiddleware, authorizeCompanyParam("companyId"), publicCtrl.serviceAvailability);
router.get("/n8n/company/:companyId/appointments", authMiddleware, authorizeCompanyParam("companyId"), appointments.aiUpcoming);
router.post("/n8n/bookings", authMiddleware, authorizeCompanyBody(), appointments.aiCreateBooking);

module.exports = router;
