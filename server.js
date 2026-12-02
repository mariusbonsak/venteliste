const express = require("express");
const http = require("http");
const session = require("express-session");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

if (IS_PRODUCTION && !process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET må settes i produksjon.");
}

if (IS_PRODUCTION) {
  app.set("trust proxy", 1);
}

app.use(express.json({ limit: "50kb" }));

/* SESSION */
const sessionMiddleware = session({
  name: "venteliste.sid",
  secret: process.env.SESSION_SECRET || "kun-for-lokal-utvikling-venteliste",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000
  }
});

app.use(sessionMiddleware);

/* SOCKET.IO BRUKER SAMME SESSION SOM EXPRESS */
io.engine.use(sessionMiddleware);

/* DATA */
const DATA_PATH = path.join(__dirname, "data", "kunder.json");
const USERS_PATH = path.join(__dirname, "data", "users.json");

const load = p => {
  if (!fs.existsSync(p)) return [];
  const data = JSON.parse(fs.readFileSync(p, "utf8"));
  return Array.isArray(data) ? data : [];
};

const save = (p, data) => {
  const tempPath = p + ".tmp";
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, p);
};

let kunder = load(DATA_PATH);
let users = load(USERS_PATH);

/* SØRG FOR AT HVERT VERKSTED HAR EN EGEN VISNINGSNØKKEL */
function lagVisningsnokler() {
  const tokensByWorkshop = new Map();
  let changed = false;

  for (const user of users) {
    if (!user.verkstedId) continue;

    let token = tokensByWorkshop.get(user.verkstedId);

    if (!token && user.displayToken) {
      token = user.displayToken;
      tokensByWorkshop.set(user.verkstedId, token);
    }

    if (!token) {
      token = crypto.randomBytes(32).toString("hex");
      tokensByWorkshop.set(user.verkstedId, token);
    }

    if (user.displayToken !== token) {
      user.displayToken = token;
      changed = true;
    }
  }

  if (changed) {
    save(USERS_PATH, users);
  }
}

lagVisningsnokler();

/* ENKEL BEGRENSNING AV LOGIN-FORSØK */
const loginAttempts = new Map();

function loginBlocked(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;

  if (Date.now() - entry.started > 15 * 60 * 1000) {
    loginAttempts.delete(ip);
    return false;
  }

  return entry.count >= 10;
}

function registerLoginFailure(ip) {
  let entry = loginAttempts.get(ip);

  if (!entry || Date.now() - entry.started > 15 * 60 * 1000) {
    entry = { started: Date.now(), count: 0 };
  }

  entry.count++;
  loginAttempts.set(ip, entry);
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

/* BUILD / ABOUT INFO */
app.get("/about", (req, res) => {
  res.json({
    app: "Venteliste",
    build: "v1.0.0",
    author: "Marius Bonsak",
    contact: "mariusbonsak@gmail.com",
    year: new Date().getFullYear()
  });
});

/* LOGIN */
app.post("/login", (req, res) => {
  const ip = req.ip;

  if (loginBlocked(ip)) {
    return res.status(429).json({
      error: "For mange innloggingsforsøk. Prøv igjen om 15 minutter."
    });
  }

  const brukernavn = String(req.body?.brukernavn || "");
  const pin = String(req.body?.pin || "");

  const user = users.find(u =>
    u.brukernavn === brukernavn &&
    String(u.pin) === pin
  );

  if (!user || !user.verkstedId) {
    registerLoginFailure(ip);
    return res.status(401).json({ error: "Feil brukernavn eller PIN." });
  }

  clearLoginFailures(ip);

  /* NY SESSION-ID VED INNLOGGING */
  req.session.regenerate(err => {
    if (err) {
      return res.status(500).json({ error: "Kunne ikke starte sesjon." });
    }

    req.session.verkstedId = user.verkstedId;

    req.session.save(err => {
      if (err) {
        return res.status(500).json({ error: "Kunne ikke lagre sesjon." });
      }

      res.json({ verkstedId: user.verkstedId });
    });
  });
});

/* SESSION CHECK */
app.get("/session", (req, res) => {
  if (!req.session.verkstedId) {
    return res.status(401).end();
  }

  res.json({ verkstedId: req.session.verkstedId });
});

/* HENT HEMMELIG VISNINGSLENKE – KREVER INNLOGGING */
app.get("/display-link", (req, res) => {
  const verkstedId = req.session.verkstedId;

  if (!verkstedId) {
    return res.status(401).json({ error: "Ikke innlogget." });
  }

  const user = users.find(u => u.verkstedId === verkstedId);

  if (!user || !user.displayToken) {
    return res.status(404).json({ error: "Fant ingen visningsnøkkel." });
  }

  res.json({
    url: `${req.protocol}://${req.get("host")}/storskjerm.html?token=${encodeURIComponent(user.displayToken)}`
  });
});

/* LOGOUT */
app.post("/logout", (req, res) => {
  const sessionRoom = req.sessionID
    ? `session:${req.sessionID}`
    : null;

  req.session.destroy(err => {
    if (sessionRoom) {
      io.in(sessionRoom).disconnectSockets(true);
    }

    res.clearCookie("venteliste.sid");

    if (err) {
      return res.status(500).json({ error: "Kunne ikke logge ut." });
    }

    res.json({ ok: true });
  });
});

/* SOCKET.IO – KONTROLLER TILGANG FØR TILKOBLING */
io.use((socket, next) => {
  const session = socket.request.session;

  /* ADMIN: GYLDIG INNLOGGET SESSION */
  if (session && session.verkstedId) {
    socket.data.role = "admin";
    socket.data.verkstedId = session.verkstedId;
    socket.data.sessionID = socket.request.sessionID;
    return next();
  }

  /* STORSKJERM: GYLDIG VISNINGSNØKKEL */
  const token = socket.handshake.auth?.displayToken;

  if (typeof token === "string" && token.length === 64) {
    const user = users.find(u => u.displayToken === token);

    if (user) {
      socket.data.role = "display";
      socket.data.verkstedId = user.verkstedId;
      return next();
    }
  }

  next(new Error("Ikke autorisert"));
});

/* SOCKET-HENDELSER */
io.on("connection", socket => {
  const verkstedId = socket.data.verkstedId;

  socket.join(verkstedId);

  if (socket.data.role === "admin" && socket.data.sessionID) {
    socket.join(`session:${socket.data.sessionID}`);
  }

  function sendOppdatering() {
    socket.emit(
      "oppdater",
      kunder.filter(k => k.verkstedId === verkstedId)
    );
  }

  /* BEHOLD JOIN-FUNKSJONEN FOR EKSISTERENDE KLIENTER.
     ID-EN FRA NETTLESEREN BRUKES IKKE. */
  socket.on("join", () => {
    sendOppdatering();
  });

  /* KUN ADMIN KAN LEGGE TIL */
  socket.on("nyKunde", kunde => {
    if (socket.data.role !== "admin") return;
    if (!kunde || typeof kunde !== "object") return;

    const id = String(kunde.id || "");
    const navn = String(kunde.navn || "").trim();
    const klarTid = String(kunde.klarTid || "");

    if (!id || !navn || navn.length > 150) return;
    if (kunder.some(k => k.id === id && k.verkstedId === verkstedId)) return;
    if (klarTid && !/^\d{2}:\d{2}$/.test(klarTid)) return;

    const ny = {
      id,
      verkstedId,
      ordre: String(kunde.ordre || "").slice(0, 50),
      navn,
      regnr: String(kunde.regnr || "").slice(0, 30),
      mekaniker: String(kunde.mekaniker || "").slice(0, 3).toUpperCase(),
      klarTid,
      startTid: Number(kunde.startTid) || Date.now()
    };

    kunder.push(ny);

    try {
      save(DATA_PATH, kunder);
      io.to(verkstedId).emit(
        "oppdater",
        kunder.filter(k => k.verkstedId === verkstedId)
      );
    } catch (err) {
      console.error("Kunne ikke lagre kunde:", err);
    }
  });

  /* KUN ADMIN KAN SLETTE – KUN EGNE KUNDER */
  socket.on("fjernKunde", data => {
    if (socket.data.role !== "admin") return;

    const id = String(data?.id || "");
    const index = kunder.findIndex(
      k => k.id === id && k.verkstedId === verkstedId
    );

    if (index === -1) return;

    kunder.splice(index, 1);

    try {
      save(DATA_PATH, kunder);
      io.to(verkstedId).emit(
        "oppdater",
        kunder.filter(k => k.verkstedId === verkstedId)
      );
    } catch (err) {
      console.error("Kunne ikke slette kunde:", err);
    }
  });

  /* KUN ADMIN KAN ENDRE TID – KUN EGNE KUNDER */
  socket.on("redigerTid", data => {
    if (socket.data.role !== "admin") return;

    const id = String(data?.id || "");
    const klarTid = String(data?.klarTid || "");

    if (!/^\d{2}:\d{2}$/.test(klarTid)) return;

    const kunde = kunder.find(
      k => k.id === id && k.verkstedId === verkstedId
    );

    if (!kunde) return;

    kunde.klarTid = klarTid;

    try {
      save(DATA_PATH, kunder);
      io.to(verkstedId).emit(
        "oppdater",
        kunder.filter(k => k.verkstedId === verkstedId)
      );
    } catch (err) {
      console.error("Kunne ikke endre kundetid:", err);
    }
  });
});

/* STATISKE FILER */
app.use(express.static(path.join(__dirname, "public")));

server.listen(PORT, () => {
  console.log(`Venteliste kjører på port ${PORT}`);
});

