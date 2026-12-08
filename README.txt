CG Staff Working Check-In Time 2026  (MySQL version)

All data (attendance, leave balances, check-in log) is stored in MySQL.
Google Sheets is no longer used.

SETUP (Windows, Node.js 18 or newer, MySQL running)
---------------------------------------------------
1. Start MySQL (XAMPP / WAMP / MySQL Server / MariaDB all work).
2. Copy ".env.example" to ".env" and set your MySQL user and password.
   XAMPP default is user root with an empty password, so often no change is needed.
   If MySQL reports PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED, enable TLS with
   MYSQL_SSL=true. If the server uses a private CA, set MYSQL_SSL_CA_FILE to
   its trusted CA PEM file. Alternatively, when TLS is unavailable, set
   MYSQL_SERVER_PUBLIC_KEY_FILE to a trusted server RSA public-key PEM file.
   Relative certificate paths are resolved from this folder. Do not enable
   public-key retrieval on an untrusted network.
3. In this folder run:

     npm install
     npm start

4. Open http://127.0.0.1:3000 and choose "Create an account" the first time.
   Passwords must be at least 12 characters. Sign-in sessions expire after 8 hours.
   Any valid email address can register; mailbox ownership is not verified.

VERCEL DEPLOYMENT
-----------------
1. Set Vercel's Root Directory to the folder containing package.json, server.js,
   and vercel.json (cg-staff-checkin-2026 in this workspace; use "." if this
   folder is already the repository root).
2. Create an external MySQL database first. Vercel cannot connect to MySQL on
   your computer. Add either MYSQL_URL (or DATABASE_URL), or MYSQL_HOST,
   MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, and MYSQL_DATABASE as Vercel
   environment variables. Set MYSQL_SSL=true if your provider requires TLS;
   use MYSQL_SSL_CA_FILE for a private CA, or MYSQL_SERVER_PUBLIC_KEY_FILE
   for a trusted server RSA public key if TLS is unavailable.
3. Give the MySQL user permission to create tables. The database itself must
   already exist; the app creates its tables and initial data on first use.
   Redeploy after setting the variables. Your existing local database is not
   copied to the hosted database automatically.

On first local start the app creates the database (default name: cg_checkin),
the tables, and fills them with the original 2026 data (leave balances,
November and December attendance). Leave balances also support 2027, with
18 annual leave days granted to every staff member. Existing 2026 balances are
preserved when the database is upgraded. After that your changes are kept in
MySQL, and restarting does not overwrite anything.

TABLES
------
staff         staff_index, name, original 2026 annual_leave
leave_entitlement staff_index, leave_year, annual_leave
leave_taken   staff_index, leave_year, month (1-12), days taken
attendance    month, staff_index, day (0 = the 1st), value (time or code)
checkin_log   log_date, staff_index, checkin, minutes_late, deducted
app_user      email and scrypt password hash
app_session   hashed session token and expiry

Attendance values: a time like 08:35, or a code: . (none) A (annual leave)
H (half AL) P (public holiday) W (work from home) O (OT) U (unpaid/sick) N (no inform).

NOTES
-----
- The server only listens on 127.0.0.1 (this computer). Do not expose it to
  the internet; login uses HTTP and email addresses are not verified.
- All signed-in accounts share the same staff, attendance, and leave records.
- Back up with:  mysqldump -u root -p cg_checkin > backup.sql
- "Reset" buttons restore the original page data into MySQL.
- Leave balances can be viewed separately for 2026 and 2027. The 2027 annual
  leave entitlement is 18 days for all staff.
- Only November and December 2026 attendance exist so far. Other months can
  be added later on request.
- If MySQL is not running the page shows the error and keeps retrying on each
  request, so you can start MySQL without restarting Node.
