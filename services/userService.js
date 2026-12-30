const pool = require("../db");
const { comparePassword, hashPassword } = require("../helpers/hash");

const findUserByEmail = async (email) => {
  const result = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  return result.rows[0];
};

const findPrimaryCompanyId = async (userId) => {
  const result = await pool.query(
    `SELECT company_id
     FROM user_companies
     WHERE user_id = $1
     ORDER BY company_id
     LIMIT 1`,
    [userId],
  );
  return result.rows[0]?.company_id ?? null;
};

const validateLogin = async (email, password) => {
  const user = await findUserByEmail(email);
  if (!user) throw new Error("User not found");

  const passwordMatch = await comparePassword(password, user.password);
  if (!passwordMatch) throw new Error("Invalid credentials");

  await setAuthProvider(user.id, "email_password");

  const { password: _, ...userWithoutPassword } = user;
  userWithoutPassword.auth_provider = "email_password";
  userWithoutPassword.company = await findPrimaryCompanyId(user.id);
  // Normaliza a flag de admin (coluna pode não existir antes da migration).
  userWithoutPassword.is_system_admin = user.is_system_admin === true;

  return userWithoutPassword;
};

const setAuthProvider = async (userId, provider) => {
  if (!["google", "email_password"].includes(provider)) {
    throw new Error("Invalid authentication provider");
  }
  await pool.query("UPDATE users SET auth_provider = $1 WHERE id = $2", [provider, userId]);
  return provider;
};

const getAllUsers = async () => {
  // Nunca retornar o hash de senha. Selecionar colunas explicitamente.
  const result = await pool.query(
    `SELECT id, name, email, active FROM users ORDER BY id DESC`,
  );
  return result.rows;
};

const createUser = async (name, email, password, active) => {
  const hashedPassword = await hashPassword(password);
  const result = await pool.query("INSERT INTO users (name, email, password, active, auth_provider) VALUES ($1, $2, $3, $4, 'email_password') RETURNING id, name, email, active, auth_provider", [
    name,
    email,
    hashedPassword,
    active,
  ]);
  return result.rows[0];
};

module.exports = { findUserByEmail, validateLogin, getAllUsers, createUser, findPrimaryCompanyId, setAuthProvider };
