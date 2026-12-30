const nodemailer = require('nodemailer');

// Envio de e-mail via SMTP (hoje: Resend — smtp.resend.com, usuário "resend",
// senha = API key "re_..."). Variáveis: MAIL_HOST, MAIL_PORT, MAIL_SECURE,
// MAIL_USER, MAIL_PASS e MAIL_FROM (aceita "email@dominio" ou
// "Nome <email@dominio>"; o domínio precisa estar verificado no Resend).

const LOG = '[mailer]';

let transporter = null;
let transporterKey = '';

const mailConfig = () => ({
    host: process.env.MAIL_HOST,
    port: Number(process.env.MAIL_PORT) || 587,
    secure: process.env.MAIL_SECURE === 'true',
    user: process.env.MAIL_USER,
    pass: process.env.MAIL_PASS,
});

const getTransporter = () => {
    const cfg = mailConfig();
    const key = [cfg.host, cfg.port, cfg.secure, cfg.user, cfg.pass].join('|');
    if (!transporter || key !== transporterKey) {
        transporter = nodemailer.createTransport({
            host: cfg.host,
            port: cfg.port,
            secure: cfg.secure,
            auth: { user: cfg.user, pass: cfg.pass },
        });
        transporterKey = key;
    }
    return transporter;
};

/** Extrai só o endereço de "Nome <email>" ou "email". */
const extractAddress = (value) => {
    const raw = String(value || '').trim().replace(/^["']|["']$/g, '');
    const match = raw.match(/<([^<>]+)>/);
    return (match ? match[1] : raw).trim();
};

/**
 * Monta o remetente com o nome exibido pedido e o endereço de MAIL_FROM
 * (ou MAIL_USER, se for um e-mail). Evita "Nome" <Outro <email>> quando
 * MAIL_FROM já vem com nome.
 */
const buildFrom = (displayName) => {
    let address = extractAddress(process.env.MAIL_FROM);
    if (!address.includes('@')) address = extractAddress(process.env.MAIL_USER);
    if (!address.includes('@')) return displayName || '';
    if (!displayName) return address;
    const safeName = String(displayName).replace(/["\\<>\r\n]/g, '').trim();
    return safeName ? `"${safeName}" <${address}>` : address;
};

/** Mascara o destinatário para os logs: jo***@dominio.com */
const maskEmail = (email) => {
    const list = Array.isArray(email) ? email : [email];
    return list
        .map((value) => {
            const [local, domain] = String(value || '').split('@');
            if (!domain) return '***';
            return `${local.slice(0, 2)}***@${domain}`;
        })
        .join(', ');
};

const describeConfig = () => {
    const cfg = mailConfig();
    return `host=${cfg.host || '(vazio)'} port=${cfg.port} secure=${cfg.secure} ` +
        `user=${cfg.user || '(vazio)'} pass=${cfg.pass ? 'definida' : '(vazia)'} ` +
        `from=${extractAddress(process.env.MAIL_FROM) || '(vazio)'}`;
};

/**
 * Checa a conexão/autenticação SMTP sem enviar nada. Chamado na
 * inicialização da API para mostrar nos logs se o envio está pronto.
 */
const verifyMailer = async () => {
    const cfg = mailConfig();
    if (!cfg.host || !cfg.user || !cfg.pass) {
        console.warn(`${LOG} configuração incompleta; e-mails não serão enviados. ${describeConfig()}`);
        return false;
    }
    const startedAt = Date.now();
    try {
        await getTransporter().verify();
        console.log(`${LOG} ✅ SMTP pronto em ${Date.now() - startedAt}ms (${describeConfig()})`);
        return true;
    } catch (err) {
        console.error(`${LOG} ❌ falha ao conectar/autenticar no SMTP (${describeConfig()}): ` +
            `code=${err.code || '-'} responseCode=${err.responseCode || '-'} ${err.message}`);
        return false;
    }
};

const sendEmailSmtp = async (from, to, subject, text, html, attachments = []) => {
    // Aceita tanto um remetente completo legado (`"Nome" <${MAIL_FROM}>`)
    // quanto só o nome; normaliza para não duplicar o "Nome <email>".
    const nameMatch = String(from || '').match(/^\s*"?([^"<]*?)"?\s*</);
    const sender = buildFrom(nameMatch ? nameMatch[1] : from);
    const startedAt = Date.now();
    console.log(`${LOG} enviando "${subject}" para ${maskEmail(to)} via ${process.env.MAIL_HOST || '(sem host)'} (from=${sender})`);

    try {
        const info = await getTransporter().sendMail({ from: sender, to, subject, text, html, attachments });
        const rejected = info.rejected || [];
        console.log(`${LOG} ✅ enviado em ${Date.now() - startedAt}ms para ${maskEmail(to)}: ` +
            `messageId=${info.messageId} accepted=${(info.accepted || []).length} rejected=${rejected.length} ` +
            `response="${info.response || ''}"`);
        if (rejected.length) {
            console.warn(`${LOG} destinatários rejeitados: ${maskEmail(rejected)}`);
        }
        return info;
    } catch (err) {
        console.error(`${LOG} ❌ falha ao enviar "${subject}" para ${maskEmail(to)} em ${Date.now() - startedAt}ms: ` +
            `code=${err.code || '-'} responseCode=${err.responseCode || '-'} response="${err.response || ''}" ${err.message}`);
        throw err;
    }
};

module.exports = { sendEmailSmtp, verifyMailer, buildFrom, extractAddress, maskEmail };
