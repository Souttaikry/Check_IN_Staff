CG Staff Working Check-In Time 2026  (MongoDB Atlas version)

All data (accounts, attendance, leave balances, check-in log) is stored in MongoDB.
Google Sheets is no longer used.

SETUP (Windows, Node.js 18 or newer, MongoDB Atlas)
---------------------------------------------------
1. Create a MongoDB Atlas cluster and a database user.
2. In Atlas Network Access, allow the IP address running this app to connect.
   For Vercel, allow the outbound addresses required by your deployment plan.
3. Copy ".env.example" to ".env" and set MONGODB_URI to the connection string
   provided by Atlas. URL-encode special characters in the database user's
   password. Keep this secret out of source control.
4. In this folder run:

     npm install
     npm start

5. Open http://127.0.0.1:3000 and choose "Create an account" the first time.
   Passwords must be at least 12 characters. Sign-in sessions expire after 8 hours.
   Any valid email address can register; mailbox ownership is not verified.

VERCEL DEPLOYMENT
-----------------
1. Set Vercel's Root Directory to the folder containing package.json, server.js,
   and vercel.json (cg-staff-checkin-2026 in this workspace; use "." if this
   folder is already the repository root).
2. Add MONGODB_URI as a Vercel environment variable using the Atlas connection
   string. Vercel cannot connect to a MongoDB server running on your computer.
3. Allow the Vercel deployment to connect in Atlas Network Access. Give the
   database user read/write access to the chosen database. The app creates its
   collections, indexes, and initial data on first use. Redeploy after setting
   the variable.

On first start the app creates the database (default name: cg_checkin), its
collections, and fills them with the original 2026 data (leave balances,
November and December attendance). Leave balances also support 2027, with
18 annual leave days granted to every staff member. After that your changes
are kept in MongoDB and restarting does not overwrite them. Existing MySQL
records and accounts are not copied automatically; export/import records and
create a new account if you need to retain data from the old installation.

COLLECTIONS
-----------
staff             staff index, name, original 2026 annual leave
leave_entitlement staff index, leave year, annual leave
leave_taken       staff index, leave year, month (1-12), days taken
attendance        month, staff index, day (0 = the 1st), value (time or code)
checkin_log       date, staff index, check-in, minutes late, leave deducted
users             email and scrypt password hash
sessions          hashed session token and expiry

Attendance values: a time like 08:35, or a code: . (none) A (annual leave)
H (half AL) P (public holiday) W (work from home) O (OT) U (unpaid/sick) N (no inform).

NOTES
-----
- The server only listens on 127.0.0.1 (this computer). Do not expose it to
  the internet; login uses HTTP and email addresses are not verified.
- All signed-in accounts share the same staff, attendance, and leave records.
- Back up with PowerShell:  mongodump --uri="$env:MONGODB_URI" --db=cg_checkin --out=backup
- "Reset" buttons restore the original page data into MongoDB.
- Leave balances can be viewed separately for 2026 and 2027. The 2027 annual
  leave entitlement is 18 days for all staff.
- Only November and December 2026 attendance exist so far. Other months can
  be added later on request.
- If MongoDB Atlas is unavailable the page shows the error and keeps retrying
  on each request, so you can restore the connection without restarting Node.
