const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const mysql = require("mysql2/promise");
const { STAFF, ATTENDANCE, expand } = require("./seed");

const ROOT = __dirname;
const scrypt = promisify(crypto.scrypt);

// Minimal .env loader (no extra dependency). Real environment variables win.
(function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line) => {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trim().startsWith("#")) return;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  });
})();

const PORT = Number(process.env.PORT || 3000);
const HOST = "127.0.0.1";
const IS_VERCEL = Boolean(process.env.VERCEL);
const LEAVE_YEARS = [2026, 2027];
const SESSION_COOKIE = "cg_session";
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const YEAR = 2026;
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

let pool = null;
let readyPromise = null;
let staffCount = STAFF.length;

function getDatabaseConfig() {
  const databaseUrl = process.env.MYSQL_URL || process.env.DATABASE_URL;
  let parsedDatabaseUrl = null;
  if (databaseUrl) {
    try {
      parsedDatabaseUrl = new URL(databaseUrl);
    } catch (error) {
      throw new Error("MYSQL_URL or DATABASE_URL must be a valid mysql:// URL.");
    }
    if (parsedDatabaseUrl.protocol !== "mysql:") {
      throw new Error("MYSQL_URL or DATABASE_URL must use the mysql:// protocol.");
    }
  }
  const database = (parsedDatabaseUrl && decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\/+/, ""))) ||
    process.env.MYSQL_DATABASE || "cg_checkin";
  if (!/^[A-Za-z0-9_]+$/.test(database)) {
    throw new Error("MYSQL_DATABASE may only contain letters, digits and underscores.");
  }
  const host = (parsedDatabaseUrl && parsedDatabaseUrl.hostname) || process.env.MYSQL_HOST || "127.0.0.1";
  const normalizedHost = host.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopbackHost = normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost === "::1" ||
    normalizedHost.startsWith("127.");
  if (IS_VERCEL && !databaseUrl && !process.env.MYSQL_HOST) {
    throw new Error("Configure MYSQL_URL or MYSQL_HOST in Vercel with a remotely reachable MySQL database.");
  }
  if (IS_VERCEL && isLoopbackHost) {
    throw new Error("Vercel cannot connect to localhost. Use the remote host from your MySQL provider in MYSQL_URL or MYSQL_HOST.");
  }
  const sslCaFile = process.env.MYSQL_SSL_CA_FILE;
  const serverPublicKeyFile = process.env.MYSQL_SERVER_PUBLIC_KEY_FILE;
  return {
    host,
    port: Number((parsedDatabaseUrl && parsedDatabaseUrl.port) || process.env.MYSQL_PORT || 3306),
    user: (parsedDatabaseUrl && decodeURIComponent(parsedDatabaseUrl.username)) || process.env.MYSQL_USER || "root",
    password: (parsedDatabaseUrl && decodeURIComponent(parsedDatabaseUrl.password)) || process.env.MYSQL_PASSWORD || "1234",
    database,
    ssl: process.env.MYSQL_SSL === "true"
      ? (sslCaFile ? { ca: fs.readFileSync(path.resolve(ROOT, sslCaFile), "utf8") } : {})
      : undefined,
    serverPublicKey: serverPublicKeyFile
      ? fs.readFileSync(path.resolve(ROOT, serverPublicKeyFile), "utf8")
      : undefined,
  };
}

function daysInMonth(month) {
  return new Date(YEAR, month, 0).getDate();
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sessionToken(request) {
  const cookies = (request.headers.cookie || "").split(";");
  const entry = cookies.find((cookie) => cookie.trim().startsWith(SESSION_COOKIE + "="));
  if (!entry) return null;
  const token = entry.trim().slice(SESSION_COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function setSessionCookie(response, token) {
  const secure = IS_VERCEL ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    SESSION_COOKIE + "=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
      SESSION_TTL_SECONDS + secure,
  );
}

function clearSessionCookie(response) {
  const secure = IS_VERCEL ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    SESSION_COOKIE + "=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" + secure,
  );
}

async function authenticate(request) {
  const token = sessionToken(request);
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const [rows] = await pool.query(
    "SELECT app_user.email FROM app_session JOIN app_user ON app_session.user_id = app_user.id WHERE app_session.token_hash = ? AND app_session.expires_at > UTC_TIMESTAMP()",
    [tokenHash],
  );
  return rows[0] || null;
}

async function issueSession(userId, response) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await pool.query("DELETE FROM app_session WHERE expires_at <= UTC_TIMESTAMP()");
  await pool.query(
    "INSERT INTO app_session (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))",
    [tokenHash, userId],
  );
  setSessionCookie(response, token);
}

async function registerAccount(body, response) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError("Registration details are required.", 400);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw httpError("Enter a valid email address.", 400);
  }
  if (Buffer.byteLength(password, "utf8") < 12 || Buffer.byteLength(password, "utf8") > 1024) {
    throw httpError("Password must be between 12 and 1024 bytes.", 400);
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = await scrypt(password, salt, 64);
  let result;
  try {
    [result] = await pool.query(
      "INSERT INTO app_user (email, password_salt, password_hash) VALUES (?, ?, ?)",
      [email, salt, passwordHash.toString("hex")],
    );
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") throw httpError("An account already exists for this email.", 409);
    throw error;
  }
  await issueSession(result.insertId, response);
  return { authenticated: true, email };
}

async function loginAccount(body, response) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError("Enter your email and password.", 400);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const [rows] = await pool.query(
    "SELECT id, email, password_salt, password_hash FROM app_user WHERE email = ? LIMIT 1",
    [email],
  );
  const user = rows[0];
  if (!user || Buffer.byteLength(password, "utf8") > 1024) {
    throw httpError("Invalid email or password.", 401);
  }
  const passwordHash = await scrypt(password, user.password_salt, 64);
  const savedHash = Buffer.from(user.password_hash, "hex");
  if (savedHash.length !== passwordHash.length || !crypto.timingSafeEqual(savedHash, passwordHash)) {
    throw httpError("Invalid email or password.", 401);
  }
  await issueSession(user.id, response);
  return { authenticated: true, email: user.email };
}

async function logoutAccount(request, response) {
  const token = sessionToken(request);
  if (token) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await pool.query("DELETE FROM app_session WHERE token_hash = ?", [tokenHash]);
  }
  clearSessionCookie(response);
  return { ok: true };
}

// ---------- database setup ----------

async function initDatabase() {
  const DB = getDatabaseConfig();
  if (!IS_VERCEL) {
    const admin = await mysql.createConnection({
      host: DB.host,
      port: DB.port,
      user: DB.user,
      password: DB.password,
      ssl: DB.ssl,
      serverPublicKey: DB.serverPublicKey,
    });
    try {
      await admin.query(
        "CREATE DATABASE IF NOT EXISTS `" + DB.database + "` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
      );
    } finally {
      await admin.end();
    }
  }

  const nextPool = mysql.createPool({
    ...DB,
    waitForConnections: true,
    connectionLimit: IS_VERCEL ? 2 : 5,
    dateStrings: true,
    charset: "utf8mb4",
  });
  try {
    await nextPool.query(`CREATE TABLE IF NOT EXISTS app_user (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_salt CHAR(32) NOT NULL,
      password_hash CHAR(128) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await nextPool.query(`CREATE TABLE IF NOT EXISTS app_session (
      token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES app_user (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    await nextPool.query(`CREATE TABLE IF NOT EXISTS staff (
      staff_index TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      annual_leave DECIMAL(5,1) NOT NULL
    ) ENGINE=InnoDB`);
    await nextPool.query(`CREATE TABLE IF NOT EXISTS leave_taken (
      staff_index TINYINT UNSIGNED NOT NULL,
      leave_year SMALLINT UNSIGNED NOT NULL,
      month TINYINT UNSIGNED NOT NULL,
      days DECIMAL(5,1) NOT NULL DEFAULT 0,
      PRIMARY KEY (staff_index, leave_year, month),
      FOREIGN KEY (staff_index) REFERENCES staff (staff_index) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    const [leaveYearColumn] = await nextPool.query("SHOW COLUMNS FROM leave_taken LIKE 'leave_year'");
    if (leaveYearColumn.length === 0) {
      try {
        await nextPool.query(
          "ALTER TABLE leave_taken ADD COLUMN leave_year SMALLINT UNSIGNED NOT NULL DEFAULT 2026 AFTER staff_index, DROP PRIMARY KEY, ADD PRIMARY KEY (staff_index, leave_year, month)",
        );
      } catch (error) {
        if (error.code !== "ER_DUP_FIELDNAME") throw error;
        const [migratedColumn] = await nextPool.query("SHOW COLUMNS FROM leave_taken LIKE 'leave_year'");
        if (migratedColumn.length === 0) throw error;
      }
    }
    await nextPool.query(`CREATE TABLE IF NOT EXISTS leave_entitlement (
      staff_index TINYINT UNSIGNED NOT NULL,
      leave_year SMALLINT UNSIGNED NOT NULL,
      annual_leave DECIMAL(5,1) NOT NULL,
      PRIMARY KEY (staff_index, leave_year),
      FOREIGN KEY (staff_index) REFERENCES staff (staff_index) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    await nextPool.query(`CREATE TABLE IF NOT EXISTS attendance (
      month TINYINT UNSIGNED NOT NULL,
      staff_index TINYINT UNSIGNED NOT NULL,
      day TINYINT UNSIGNED NOT NULL,
      value VARCHAR(8) NOT NULL DEFAULT '.',
      PRIMARY KEY (month, staff_index, day),
      FOREIGN KEY (staff_index) REFERENCES staff (staff_index) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    await nextPool.query(`CREATE TABLE IF NOT EXISTS checkin_log (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      log_date DATE NOT NULL,
      staff_index TINYINT UNSIGNED NOT NULL,
      checkin CHAR(5) NOT NULL,
      minutes_late INT NOT NULL,
      deducted DECIMAL(3,1) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (staff_index) REFERENCES staff (staff_index) ON DELETE CASCADE
    ) ENGINE=InnoDB`);

    const [[{ total }]] = await nextPool.query("SELECT COUNT(*) AS total FROM staff");
    if (total === 0) await seed(nextPool);
    await nextPool.query(
      "INSERT IGNORE INTO leave_entitlement (staff_index, leave_year, annual_leave) SELECT staff_index, 2026, annual_leave FROM staff",
    );
    await nextPool.query(
      "INSERT IGNORE INTO leave_entitlement (staff_index, leave_year, annual_leave) SELECT staff_index, 2027, 18 FROM staff",
    );
    const [[{ total: count }]] = await nextPool.query("SELECT COUNT(*) AS total FROM staff");
    staffCount = count;
  } catch (error) {
    await nextPool.end().catch(() => {});
    throw error;
  }
  pool = nextPool;
}

async function seed(db) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    for (let i = 0; i < STAFF.length; i += 1) {
      const [name, annual, months] = STAFF[i];
      await connection.query("INSERT IGNORE INTO staff (staff_index, name, annual_leave) VALUES (?, ?, ?)", [i, name, annual]);
      await connection.query(
        "INSERT IGNORE INTO leave_taken (staff_index, leave_year, month, days) VALUES ?",
        [months.map((days, m) => [i, 2026, m + 1, days])],
      );
    }
    for (const month of Object.keys(ATTENDANCE)) {
      const rows = [];
      ATTENDANCE[month].forEach((text, i) => {
        const values = expand(text);
        for (let d = 0; d < daysInMonth(Number(month)); d += 1) {
          rows.push([Number(month), i, d, values[d] || "."]);
        }
      });
      await connection.query("INSERT IGNORE INTO attendance (month, staff_index, day, value) VALUES ?", [rows]);
    }
    await connection.commit();
    console.log("New database seeded with the original 2026 data.");
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function dbErrorMessage(error) {
  const hints = {
    ECONNREFUSED: "MySQL is not running or the host/port is wrong. Start MySQL (for example in XAMPP) and check MYSQL_HOST / MYSQL_PORT.",
    ER_ACCESS_DENIED_ERROR: "MySQL rejected the user name or password. Check MYSQL_USER / MYSQL_PASSWORD in .env.",
    ER_DBACCESS_DENIED_ERROR: "This MySQL user may not create or use the database. Grant it access or use another user.",
    ENOTFOUND: "The MySQL host name could not be found. Check MYSQL_HOST.",
    PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED: "Enable TLS with MYSQL_SSL=true, or configure MYSQL_SERVER_PUBLIC_KEY_FILE with a trusted server public-key PEM. Avoid allowing public-key retrieval on an untrusted network.",
  };
  return (hints[error.code] ? hints[error.code] + " " : "") + "(" + (error.code || "error") + ": " + error.message + ")";
}

function ensureReady() {
  if (!readyPromise) {
    readyPromise = initDatabase().catch((error) => {
      readyPromise = null; // retry on the next request
      throw httpError("Cannot use the MySQL database. " + dbErrorMessage(error), 503);
    });
  }
  return readyPromise;
}

// ---------- validation ----------

function validHalfDayValue(value) {
  return Number.isFinite(value) && value >= 0 && value <= 366 && Number.isInteger(value * 2);
}

function validAttendanceValue(value) {
  if (typeof value !== "string") return false;
  if (value === "." || ["A", "H", "P", "W", "O", "U", "N"].includes(value)) return true;
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return Number(value.slice(0, 2)) <= 23 && Number(value.slice(3, 5)) <= 59;
}

function validStaffIndex(value) {
  return Number.isInteger(value) && value >= 0 && value < staffCount;
}

function validMonth(value) {
  return Number.isInteger(value) && value >= 1 && value <= 12;
}

function validLeaveYear(value) {
  return LEAVE_YEARS.includes(value);
}

function validDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

// ---------- data operations ----------

async function syncData() {
  const [staffRows] = await pool.query("SELECT staff_index, name, annual_leave FROM staff ORDER BY staff_index");
  const [leaveRows] = await pool.query("SELECT staff_index, leave_year, month, days FROM leave_taken");
  const [entitlementRows] = await pool.query(
    "SELECT staff_index, leave_year, annual_leave FROM leave_entitlement",
  );
  const [attendanceRows] = await pool.query(
    "SELECT month, staff_index, day, value FROM attendance ORDER BY month, staff_index, day",
  );
  const [logRows] = await pool.query(
    "SELECT log_date, staff_index, checkin, minutes_late, deducted FROM checkin_log ORDER BY id DESC",
  );

  const leave = {};
  LEAVE_YEARS.forEach((year) => {
    leave[year] = staffRows.map((row) => ({
      name: row.name,
      annual: Number(row.annual_leave),
      months: Array(12).fill(0),
    }));
  });
  entitlementRows.forEach((row) => {
    if (leave[row.leave_year] && leave[row.leave_year][row.staff_index]) {
      leave[row.leave_year][row.staff_index].annual = Number(row.annual_leave);
    }
  });
  leaveRows.forEach((row) => {
    if (leave[row.leave_year] && leave[row.leave_year][row.staff_index]) {
      leave[row.leave_year][row.staff_index].months[row.month - 1] = Number(row.days);
    }
  });

  const attendance = {};
  attendanceRows.forEach((row) => {
    const month = attendance[row.month] || (attendance[row.month] = {
      days: daysInMonth(row.month),
      names: staffRows.map((s) => s.name),
      rows: staffRows.map(() => Array(daysInMonth(row.month)).fill(".")),
    });
    if (month.rows[row.staff_index] && row.day < month.days) month.rows[row.staff_index][row.day] = row.value;
  });

  return {
    attendance,
    leave,
    log: logRows.map((row) => ({
      i: row.staff_index,
      date: row.log_date,
      ci: row.checkin,
      late: row.minutes_late,
      d: Number(row.deducted),
    })),
  };
}

async function writeAttendance(body) {
  const { month, staffIndex, dayIndex, value } = body;
  if (!validMonth(month) || !validStaffIndex(staffIndex) || !Number.isInteger(dayIndex) ||
      dayIndex < 0 || dayIndex >= daysInMonth(month) || !validAttendanceValue(value)) {
    throw httpError("Invalid attendance update.", 400);
  }
  await pool.query(
    "INSERT INTO attendance (month, staff_index, day, value) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    [month, staffIndex, dayIndex, value],
  );
  return { ok: true };
}

async function writeAttendanceBatch(body) {
  const { month, values } = body;
  if (!validMonth(month) || !Array.isArray(values) || values.length !== staffCount ||
      values.some((row) => !Array.isArray(row) || row.length > daysInMonth(month))) {
    throw httpError("Invalid attendance reset.", 400);
  }
  const rows = [];
  values.forEach((staffValues, staffIndex) => {
    staffValues.forEach((value, dayIndex) => {
      if (!validAttendanceValue(value)) throw httpError("Invalid attendance value.", 400);
      rows.push([month, staffIndex, dayIndex, value]);
    });
  });
  if (rows.length) {
    await pool.query(
      "INSERT INTO attendance (month, staff_index, day, value) VALUES ? ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [rows],
    );
  }
  return { ok: true };
}

async function writeLeave(body) {
  const { year, staffIndex, monthIndex, value } = body;
  if (!validLeaveYear(year) || !validStaffIndex(staffIndex) || !Number.isInteger(monthIndex) || monthIndex < 0 ||
      monthIndex > 11 || !validHalfDayValue(value)) {
    throw httpError("Invalid leave balance update.", 400);
  }
  await pool.query(
    "INSERT INTO leave_taken (staff_index, leave_year, month, days) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE days = VALUES(days)",
    [staffIndex, year, monthIndex + 1, value],
  );
  return { ok: true };
}

async function writeLeaveBatch(body) {
  const { year, values } = body;
  if (!validLeaveYear(year) || !Array.isArray(values) || values.length !== staffCount * 12) {
    throw httpError("Invalid leave balance reset.", 400);
  }
  const rows = values.map((entry) => {
    if (!entry || !validStaffIndex(entry.staffIndex) || !Number.isInteger(entry.monthIndex) ||
        entry.monthIndex < 0 || entry.monthIndex > 11 || !validHalfDayValue(entry.value)) {
      throw httpError("Invalid leave balance value.", 400);
    }
    return [entry.staffIndex, year, entry.monthIndex + 1, entry.value];
  });
  await pool.query(
    "INSERT INTO leave_taken (staff_index, leave_year, month, days) VALUES ? ON DUPLICATE KEY UPDATE days = VALUES(days)",
    [rows],
  );
  return { ok: true };
}

async function writeCheckin(body) {
  const { staffIndex, date, checkin, late } = body;
  if (!validStaffIndex(staffIndex) || !validDate(date) || typeof checkin !== "string" ||
      !/^\d{2}:\d{2}$/.test(checkin) || Number(checkin.slice(0, 2)) > 23 ||
      Number(checkin.slice(3, 5)) > 59 || !Number.isInteger(late) || late < 0 || late > 1440) {
    throw httpError("Invalid check-in record.", 400);
  }
  const deduction = late < 1 ? 0 : late > 60 ? 2 : late > 30 ? 1 : 0.5;
  const year = Number(date.slice(0, 4));
  if (!validLeaveYear(year)) throw httpError("Check-in date must be in a supported leave year.", 400);
  const month = Number(date.slice(5, 7));
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query(
      "INSERT INTO leave_taken (staff_index, leave_year, month, days) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE days = days + VALUES(days)",
      [staffIndex, year, month, deduction],
    );
    await connection.query(
      "INSERT INTO checkin_log (log_date, staff_index, checkin, minutes_late, deducted) VALUES (?, ?, ?, ?, ?)",
      [date, staffIndex, checkin, late, deduction],
    );
    const [[row]] = await connection.query(
      "SELECT days FROM leave_taken WHERE staff_index = ? AND leave_year = ? AND month = ?",
      [staffIndex, year, month],
    );
    await connection.commit();
    return {
      ok: true,
      deduction,
      updatedLeave: Number(row.days),
      logEntry: { i: staffIndex, date, ci: checkin, late, d: deduction },
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function clearCheckins() {
  await pool.query("DELETE FROM checkin_log");
  return { ok: true };
}

// ---------- HTTP ----------

async function readJson(request) {
  if (request.body !== undefined) {
    if (typeof request.body !== "string" && !Buffer.isBuffer(request.body)) return request.body;
    try {
      return JSON.parse(String(request.body));
    } catch (error) {
      throw httpError("Request body must be valid JSON.", 400);
    }
  }
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 1024 * 1024) throw httpError("Request body is too large.", 413);
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw httpError("Request body must be valid JSON.", 400);
  }
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

async function serveStatic(response, pathname) {
  const requested = pathname === "/" ? "index.html" :
    pathname === "/login" ? "login.html" : decodeURIComponent(pathname.slice(1));
  if (!["index.html", "login.html", "Styles.css", "styles.css"].includes(requested)) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  const filename = path.join(ROOT, requested === "styles.css" ? "Styles.css" : requested);
  let contents;
  try {
    contents = await fs.promises.readFile(filename);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: "File not found." });
      return;
    }
    throw error;
  }
  response.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(filename)] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  response.end(contents);
}

async function handle(request, response) {
  const url = new URL(request.url, "http://" + HOST);
  if (url.pathname.startsWith("/api/")) {
    const requestHost = request.headers["x-forwarded-host"] || request.headers.host || HOST + ":" + PORT;
    const requestProtocol = request.headers["x-forwarded-proto"] || "http";
    const expectedOrigin = String(requestProtocol).split(",")[0].trim() + "://" +
      String(requestHost).split(",")[0].trim();
    if (request.headers.origin && request.headers.origin !== expectedOrigin) {
      sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
      return;
    }
    await ensureReady();
    const route = request.method + " " + url.pathname;
    const handlers = {
      "GET /api/session": async () => {
        const user = await authenticate(request);
        return user ? { authenticated: true, email: user.email } : { authenticated: false };
      },
      "POST /api/login": async () => loginAccount(await readJson(request), response),
      "POST /api/register": async () => registerAccount(await readJson(request), response),
      "POST /api/logout": async () => logoutAccount(request, response),
      "GET /api/sync": () => syncData(),
      "PUT /api/attendance": async () => writeAttendance(await readJson(request)),
      "PUT /api/attendance/batch": async () => writeAttendanceBatch(await readJson(request)),
      "PUT /api/leave": async () => writeLeave(await readJson(request)),
      "PUT /api/leave/batch": async () => writeLeaveBatch(await readJson(request)),
      "POST /api/checkins": async () => writeCheckin(await readJson(request)),
      "DELETE /api/checkins": () => clearCheckins(),
    };
    if (!handlers[route]) {
      sendJson(response, 404, { error: "API route not found." });
      return;
    }
    const publicRoutes = new Set([
      "GET /api/session",
      "POST /api/login",
      "POST /api/register",
      "POST /api/logout",
    ]);
    if (!publicRoutes.has(route) && !(await authenticate(request))) {
      sendJson(response, 401, { error: "Sign in is required." });
      return;
    }
    sendJson(response, 200, await handlers[route]());
    return;
  }
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }
  const requested = url.pathname === "/" ? "index.html" :
    url.pathname === "/login" ? "login.html" : decodeURIComponent(url.pathname.slice(1));
  if (requested === "index.html") {
    try {
      await ensureReady();
    } catch (error) {
      console.error("Could not verify session before serving the app:", error.message);
      response.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (!(await authenticate(request))) {
      response.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      response.end();
      return;
    }
  }
  await serveStatic(response, url.pathname);
}

async function main() {
  try {
    await ensureReady();
    const DB = getDatabaseConfig();
    console.log("Connected to MySQL database \"" + DB.database + "\" on " + DB.host + ":" + DB.port + ".");
  } catch (error) {
    console.error(error.message);
    console.error("The page will still open; it will keep retrying MySQL on each request.");
  }
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      const status = error.statusCode || 500;
      if (status >= 500) console.error("Request failed:", error.message);
      sendJson(response, status, { error: status >= 500 && status !== 503 ? "Database request failed: " + error.message : error.message });
    });
  });
  server.listen(PORT, HOST, () => {
    console.log("CG Staff Check-In running at http://" + HOST + ":" + PORT);
  });
}

module.exports = handle;

if (require.main === module) main();
