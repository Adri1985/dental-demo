const crypto = require("crypto");

const USE_DB = !!process.env.DATABASE_URL;
console.log(`[db] modo: ${USE_DB ? "PostgreSQL" : "memoria"}`);

const store = {
  patients: {}, messages: {}, claudeHistory: {}, config: {},
  users: {}, consultorios: {}, invitaciones: [], profiles: [],
};

// ─────────────────────────────────────────────
//  CIFRADO DE CREDENCIALES (AES-256-CBC)
// ─────────────────────────────────────────────
// Las credenciales de los perfiles nunca se guardan en texto plano.
// El formato almacenado es "<iv en hex>:<ciphertext en hex>".

function getEncryptionKey() {
  const k = process.env.ENCRYPTION_KEY || "";
  if (k.length === 32) return Buffer.from(k, "utf8");
  if (!k) {
    console.warn("[crypto] ENCRYPTION_KEY no está seteada — las credenciales se cifran con una clave derivada por defecto. NO usar así en producción.");
  } else {
    console.warn(`[crypto] ENCRYPTION_KEY tiene ${k.length} chars en vez de 32 — se deriva una clave de 32 bytes con sha256.`);
  }
  return crypto.createHash("sha256").update(k).digest();
}

function encrypt(text) {
  if (text === null || text === undefined || text === "") return null;
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", getEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  return `${iv.toString("hex")}:${enc.toString("hex")}`;
}

function decrypt(text) {
  if (text === null || text === undefined || text === "") return null;
  const str = String(text);
  const sep = str.indexOf(":");
  // Si no tiene el formato iv:payload asumimos que quedó en texto plano de antes
  if (sep !== 32) return str;
  try {
    const iv  = Buffer.from(str.slice(0, sep), "hex");
    const enc = Buffer.from(str.slice(sep + 1), "hex");
    const decipher = crypto.createDecipheriv("aes-256-cbc", getEncryptionKey(), iv);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch (e) {
    console.error("[crypto] no se pudo descifrar una credencial:", e.message);
    return null;
  }
}

let pool = null;
if (USE_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL?.includes("render.com") ? { rejectUnauthorized: false } : false,
  });
}

// ─────────────────────────────────────────────
//  INIT
// ─────────────────────────────────────────────
async function initDB() {
  if (!USE_DB) {
    console.log("[db] corriendo en memoria");
    store.config = {
      horario_manana_desde: "09:30", horario_manana_hasta: "13:00",
      horario_tarde_desde: "14:00", horario_tarde_hasta: "17:00",
      estilo_conversacion: "profesional_amigable",
      bot_whatsapp_number: "15551445115",
    };
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS consultorios (
      id         SERIAL PRIMARY KEY,
      nombre     TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS users (
      id             SERIAL PRIMARY KEY,
      consultorio_id INTEGER REFERENCES consultorios(id),
      email          TEXT UNIQUE NOT NULL,
      password_hash  TEXT NOT NULL,
      nombre         TEXT,
      descripcion    TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS invitaciones (
      id             SERIAL PRIMARY KEY,
      consultorio_id INTEGER NOT NULL REFERENCES consultorios(id),
      email          TEXT NOT NULL,
      token          TEXT NOT NULL UNIQUE,
      usado          BOOLEAN DEFAULT false,
      expires_at     TIMESTAMPTZ NOT NULL,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS patients (
      telefono       TEXT PRIMARY KEY,
      nombre         TEXT,
      dni            TEXT,
      obra_social    TEXT,
      modo           TEXT DEFAULT 'bot',
      consultorio_id INTEGER REFERENCES consultorios(id) DEFAULT 1,
      created_at     TIMESTAMPTZ DEFAULT NOW(),
      updated_at     TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS messages (
      id       SERIAL PRIMARY KEY,
      telefono TEXT NOT NULL REFERENCES patients(telefono),
      role     TEXT NOT NULL,
      text     TEXT NOT NULL,
      ts       TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_messages_telefono ON messages(telefono);

    CREATE TABLE IF NOT EXISTS claude_history (
      telefono TEXT PRIMARY KEY REFERENCES patients(telefono),
      history  JSONB NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS consultorio_config (
      clave      TEXT PRIMARY KEY,
      valor      TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS coberturas (
      id                   SERIAL PRIMARY KEY,
      obra_social          TEXT NOT NULL,
      descuento_pct        INTEGER NOT NULL DEFAULT 0,
      primera_consulta_only BOOLEAN DEFAULT false,
      activa               BOOLEAN DEFAULT true,
      created_at           TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS coberturas (
      id                   SERIAL PRIMARY KEY,
      obra_social          TEXT NOT NULL,
      descuento_pct        INTEGER NOT NULL DEFAULT 0,
      primera_consulta_only BOOLEAN DEFAULT false,
      activa               BOOLEAN DEFAULT true,
      created_at           TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS integration_profiles (
      id                          SERIAL PRIMARY KEY,
      consultorio_id              INTEGER REFERENCES consultorios(id) ON DELETE CASCADE,
      nombre                      TEXT NOT NULL,
      activo                      BOOLEAN DEFAULT false,
      whatsapp_phone_number_id    TEXT,
      whatsapp_token              TEXT,
      whatsapp_verify_token       TEXT,
      google_service_account_json TEXT,
      calendar_id                 TEXT,
      created_at                  TIMESTAMPTZ DEFAULT NOW(),
      updated_at                  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS practicas (
      id                  SERIAL PRIMARY KEY,
      nombre              TEXT NOT NULL,
      duracion_min        INTEGER NOT NULL DEFAULT 30,
      precio              INTEGER NOT NULL DEFAULT 50,
      requiere            TEXT,
      para_agente         BOOLEAN DEFAULT true,
      para_turno_directo  BOOLEAN DEFAULT true,
      activa              BOOLEAN DEFAULT true,
      orden               INTEGER DEFAULT 0,
      created_at          TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO consultorio_config (clave, valor) VALUES
      ('horario_manana_desde',        '09:30'),
      ('horario_manana_hasta',        '13:00'),
      ('horario_tarde_desde',         '14:00'),
      ('horario_tarde_hasta',         '17:00'),
      ('estilo_conversacion',         'profesional_amigable'),
      ('bot_whatsapp_number',         '15551445115'),
      ('precio_consulta',            '0'),
      ('precio_consulta',             '50000'),
      ('cancelacion_anticipacion_hs', '24'),
      ('tolerancia_llegada_min',      '15'),
      ('anticipacion_nuevo_min',      '10'),
      ('palabras_alarma',             'dolor fuerte, hinchazón, sangrado, fiebre, accidente, golpe, urgencia, emergencia'),
      ('flujo_paciente_nuevo',        '1. Saludar de forma breve\n2. Pedir nombre completo y obra social (de a uno, nunca todos juntos)\n3. Informar el valor de la consulta\n4. Si acepta, buscar disponibilidad y asignar turno\n5. Confirmar el turno con todos los datos'),
      ('flujo_paciente_existente',    '1. Saludar por su nombre\n2. Preguntar qué necesita\n3. Buscar disponibilidad y asignar turno\n4. Confirmar'),
      ('mensaje_bienvenida',          '')
    ON CONFLICT (clave) DO NOTHING;
  `);
  // Migraciones — agregar columnas nuevas si no existen
  await pool.query(`
    CREATE TABLE IF NOT EXISTS coberturas (
      id                    SERIAL PRIMARY KEY,
      obra_social           TEXT NOT NULL,
      descuento_pct         INTEGER NOT NULL DEFAULT 0,
      primera_consulta_only BOOLEAN DEFAULT false,
      activa                BOOLEAN DEFAULT true,
      created_at            TIMESTAMPTZ DEFAULT NOW()
    );
  `).catch(e => console.log("[db] migracion coberturas:", e.message));

  // Migraciones — agregar columnas nuevas si no existen
  // Esto permite evolucionar el schema sin perder datos
  await pool.query(`
    ALTER TABLE practicas ADD COLUMN IF NOT EXISTS para_agente        BOOLEAN DEFAULT true;
    ALTER TABLE practicas ADD COLUMN IF NOT EXISTS para_turno_directo BOOLEAN DEFAULT true;
    ALTER TABLE practicas ADD COLUMN IF NOT EXISTS precio             INTEGER DEFAULT 50;
    ALTER TABLE practicas ADD COLUMN IF NOT EXISTS moneda             TEXT DEFAULT 'ARS';
  `).catch(e => console.log("[db] migracion practicas:", e.message));

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS telefono TEXT;
  `).catch(e => console.log("[db] migracion users telefono:", e.message));

  await pool.query(`
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS consultorio_id INTEGER REFERENCES consultorios(id) DEFAULT 1;
    CREATE INDEX IF NOT EXISTS idx_patients_consultorio ON patients(consultorio_id);
  `).catch(e => console.log("[db] migracion patients consultorio_id:", e.message));

  await pool.query(`
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS es_manual BOOLEAN DEFAULT false;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_by   TEXT;
  `).catch(e => console.log("[db] migracion messages es_manual/sent_by:", e.message));

  await pool.query(`
    ALTER TABLE integration_profiles ADD COLUMN IF NOT EXISTS claude_model TEXT DEFAULT 'claude-haiku-4-5';
  `).catch(e => console.log("[db] migracion integration_profiles claude_model:", e.message));

  await pool.query(`
    ALTER TABLE integration_profiles ADD COLUMN IF NOT EXISTS calendar_gmail TEXT;
  `).catch(e => console.log("[db] migracion integration_profiles calendar_gmail:", e.message));

  await pool.query(`
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS en_alerta BOOLEAN DEFAULT false;
  `).catch(e => console.log("[db] migracion patients en_alerta:", e.message));

  await pool.query(`
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS primer_turno_realizado BOOLEAN DEFAULT false;
  `).catch(e => console.log("[db] migracion patients primer_turno_realizado:", e.message));

  await pool.query(`
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS source    TEXT     DEFAULT 'manual';
  `).catch(e => console.log("[db] migracion patients is_active/source:", e.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS pending_tasks (
      id           SERIAL PRIMARY KEY,
      telefono     TEXT REFERENCES patients(telefono) ON DELETE CASCADE,
      motivo       TEXT,
      fecha_desde  TEXT,
      fecha_hasta  TEXT,
      duracion_min INTEGER DEFAULT 30,
      status       TEXT DEFAULT 'preview',
      created_by   TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW(),
      updated_at   TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pending_tasks_telefono ON pending_tasks(telefono);
    CREATE INDEX IF NOT EXISTS idx_pending_tasks_status   ON pending_tasks(status);
  `).catch(e => console.log("[db] migracion pending_tasks:", e.message));

  await pool.query(`ALTER TABLE pending_tasks ADD COLUMN IF NOT EXISTS opciones TEXT`)
    .catch(e => console.log("[db] migracion opciones:", e.message));
  // true = la duración es la de la práctica con la que se buscaron las opciones (coordinaciones nuevas)
  await pool.query(`ALTER TABLE pending_tasks ADD COLUMN IF NOT EXISTS duracion_definida BOOLEAN DEFAULT false`)
    .catch(e => console.log("[db] migracion duracion_definida:", e.message));

  // Registro de turnos (Calendar sigue siendo la agenda; acá queda el estado y su historial)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS turnos (
      id                      SERIAL PRIMARY KEY,
      consultorio_id          INTEGER,
      event_id                TEXT UNIQUE NOT NULL,
      telefono                TEXT,
      nombre                  TEXT,
      practica                TEXT,
      inicio                  TIMESTAMPTZ,
      duracion_min            INTEGER,
      origen                  TEXT,
      estado                  TEXT DEFAULT 'agendado',
      recordatorio_enviado_at TIMESTAMPTZ,
      respuesta               TEXT,
      respuesta_at            TIMESTAMPTZ,
      created_at              TIMESTAMPTZ DEFAULT NOW(),
      updated_at              TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_turnos_inicio   ON turnos(inicio);
    CREATE INDEX IF NOT EXISTS idx_turnos_telefono ON turnos(telefono);
    CREATE TABLE IF NOT EXISTS turno_eventos (
      id         SERIAL PRIMARY KEY,
      turno_id   INTEGER REFERENCES turnos(id) ON DELETE CASCADE,
      tipo       TEXT,
      detalle    TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_turno_eventos_created ON turno_eventos(created_at DESC);
  `).catch(e => console.log("[db] migracion turnos:", e.message));

  // Grupo familiar: personas a cargo de un titular (el teléfono que escribe por WhatsApp)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS familiares (
      id               SERIAL PRIMARY KEY,
      telefono_titular TEXT NOT NULL REFERENCES patients(telefono) ON DELETE CASCADE ON UPDATE CASCADE,
      consultorio_id   INTEGER,
      nombre           TEXT NOT NULL,
      dni              TEXT,
      obra_social      TEXT,
      creado_por       TEXT,
      created_at       TIMESTAMPTZ DEFAULT NOW(),
      updated_at       TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_familiares_titular ON familiares(telefono_titular);
    ALTER TABLE turnos        ADD COLUMN IF NOT EXISTS familiar_id INTEGER REFERENCES familiares(id) ON DELETE SET NULL;
    ALTER TABLE turnos        ADD COLUMN IF NOT EXISTS recordatorio_wamid TEXT;
    ALTER TABLE pending_tasks ADD COLUMN IF NOT EXISTS familiar_id INTEGER REFERENCES familiares(id) ON DELETE SET NULL;
  `).catch(e => console.log("[db] migracion familiares:", e.message));

  // Una persona del grupo familiar puede estar a cargo de varios titulares (padre y madre): vínculos N:N.
  // La persona se identifica por su DNI (único por consultorio).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS familiar_titulares (
      familiar_id      INTEGER NOT NULL REFERENCES familiares(id) ON DELETE CASCADE,
      telefono_titular TEXT NOT NULL REFERENCES patients(telefono) ON DELETE CASCADE ON UPDATE CASCADE,
      creado_por       TEXT,
      created_at       TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (familiar_id, telefono_titular)
    );
    CREATE INDEX IF NOT EXISTS idx_familiar_titulares_tel ON familiar_titulares(telefono_titular);
    INSERT INTO familiar_titulares (familiar_id, telefono_titular, creado_por, created_at)
      SELECT f.id, f.telefono_titular, f.creado_por, f.created_at FROM familiares f
      WHERE f.telefono_titular IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM familiar_titulares l WHERE l.familiar_id = f.id)
      ON CONFLICT DO NOTHING;
    ALTER TABLE familiares ALTER COLUMN telefono_titular DROP NOT NULL;
    ALTER TABLE familiares DROP CONSTRAINT IF EXISTS familiares_telefono_titular_fkey;
    ALTER TABLE familiares ADD CONSTRAINT familiares_telefono_titular_fkey
      FOREIGN KEY (telefono_titular) REFERENCES patients(telefono) ON DELETE SET NULL ON UPDATE CASCADE;
    UPDATE familiares SET dni = NULLIF(regexp_replace(dni, '\\D', '', 'g'), '') WHERE dni IS NOT NULL AND dni !~ '^\\d+$';
  `).catch(e => console.log("[db] migracion familiar_titulares:", e.message));
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_familiares_dni ON familiares (COALESCE(consultorio_id, 1), dni) WHERE dni IS NOT NULL`)
    .catch(e => console.log("[db] migracion DNI único de familiares (¿DNI repetidos?):", e.message));

  // Historial de conversaciones del equipo con Mía (coordinaciones)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_mia_log (
      id                SERIAL PRIMARY KEY,
      consultorio_id    INTEGER,
      canal             TEXT,
      usuario           TEXT,
      mensaje           TEXT,
      respuesta         TEXT,
      acciones          JSONB DEFAULT '[]'::jsonb,
      pending_task_id   INTEGER,
      telefono_paciente TEXT,
      created_at        TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_admin_mia_log_created ON admin_mia_log(created_at DESC);
  `).catch(e => console.log("[db] migracion admin_mia_log:", e.message));

  // Lista de espera: pacientes que quieren un turno en un rango de fechas sin lugar.
  // Cuando un paciente cancela, se avisa al equipo si alguien de la lista entra en ese hueco.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lista_espera (
      id              SERIAL PRIMARY KEY,
      consultorio_id  INTEGER,
      telefono        TEXT NOT NULL REFERENCES patients(telefono) ON DELETE CASCADE,
      familiar_id     INTEGER REFERENCES familiares(id) ON DELETE CASCADE,
      nombre          TEXT,
      motivo          TEXT,
      duracion_min    INTEGER DEFAULT 30,
      fecha_desde     TEXT NOT NULL,
      fecha_hasta     TEXT NOT NULL,
      nota            TEXT,
      estado          TEXT DEFAULT 'esperando',
      creado_por      TEXT,
      cerrado_detalle TEXT,
      hueco_inicio    TIMESTAMPTZ,
      hueco_label     TEXT,
      hueco_at        TIMESTAMPTZ,
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_lista_espera_estado ON lista_espera(consultorio_id, estado);
    ALTER TABLE lista_espera ADD COLUMN IF NOT EXISTS libres_al_anotar JSONB;
  `).catch(e => console.log("[db] migracion lista_espera:", e.message));

  await migrarEnvAPerfil().catch(e => console.log("[migration] error:", e.message));

  console.log("[db] tablas listas (PostgreSQL)");
}

// Corre una sola vez: si el consultorio 1 todavía no tiene perfiles, crea uno
// con las credenciales que hoy viven en las variables de entorno.
async function migrarEnvAPerfil() {
  const { rows: cons } = await pool.query("SELECT id FROM consultorios WHERE id = 1");
  if (!cons.length) return;

  const { rows: existentes } = await pool.query(
    "SELECT id FROM integration_profiles WHERE consultorio_id = 1 LIMIT 1"
  );
  if (existentes.length) return;

  await createProfile({
    consultorio_id:              1,
    nombre:                      "Test mode",
    activo:                      true,
    whatsapp_phone_number_id:    process.env.WHATSAPP_PHONE_NUMBER_ID,
    whatsapp_token:              process.env.WHATSAPP_TOKEN,
    whatsapp_verify_token:       process.env.WHATSAPP_VERIFY_TOKEN,
    google_service_account_json: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
    calendar_id:                 process.env.CALENDAR_ID_DR_DIEGO,
  });
  console.log("[migration] perfil 'Test mode' creado desde env vars");
}

// ─────────────────────────────────────────────
//  AUTH — consultorios, users, invitaciones
// ─────────────────────────────────────────────

async function createConsultorio(nombre) {
  if (!USE_DB) {
    const id = Date.now();
    store.consultorios[id] = { id, nombre, created_at: new Date().toISOString() };
    return store.consultorios[id];
  }
  const { rows } = await pool.query("INSERT INTO consultorios (nombre) VALUES ($1) RETURNING *", [nombre]);
  return rows[0];
}

async function getConsultorio(id) {
  if (!USE_DB) return store.consultorios[id] || null;
  const { rows } = await pool.query("SELECT * FROM consultorios WHERE id = $1", [id]);
  return rows[0] || null;
}

async function createUser({ email, password_hash, nombre, descripcion, consultorio_id }) {
  if (!USE_DB) {
    const id = Date.now();
    store.users[email] = { id, email, password_hash, nombre: nombre || null, descripcion: descripcion || null, consultorio_id: consultorio_id || null, created_at: new Date().toISOString() };
    return store.users[email];
  }
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, nombre, descripcion, consultorio_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [email, password_hash, nombre || null, descripcion || null, consultorio_id || null]
  );
  return rows[0];
}

async function getUserByEmail(email) {
  if (!USE_DB) return store.users[email] || null;
  const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  return rows[0] || null;
}

async function updateUserConsultorio(userId, consultorio_id) {
  if (!USE_DB) {
    const user = Object.values(store.users).find(u => u.id === userId);
    if (user) user.consultorio_id = consultorio_id;
    return user;
  }
  const { rows } = await pool.query(
    "UPDATE users SET consultorio_id = $1 WHERE id = $2 RETURNING *",
    [consultorio_id, userId]
  );
  return rows[0];
}

async function getUsersByConsultorio(consultorio_id) {
  if (!USE_DB) return Object.values(store.users).filter(u => u.consultorio_id === consultorio_id);
  const { rows } = await pool.query(
    "SELECT id, email, nombre, descripcion, telefono, created_at FROM users WHERE consultorio_id = $1 ORDER BY created_at ASC",
    [consultorio_id]
  );
  return rows;
}

async function updateTeamMember(id, { nombre, telefono }) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "UPDATE users SET nombre = $1, telefono = $2 WHERE id = $3 RETURNING id, email, nombre, telefono, descripcion",
    [nombre || null, telefono || null, id]
  );
  return rows[0] || null;
}

async function getUserByTelefono(telefono, consultorio_id) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "SELECT * FROM users WHERE telefono = $1 AND consultorio_id = $2 LIMIT 1",
    [telefono, consultorio_id]
  );
  return rows[0] || null;
}

async function createInvitacion({ consultorio_id, email, token }) {
  const expires_at = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  if (!USE_DB) {
    const inv = { id: Date.now(), consultorio_id, email, token, usado: false, expires_at: expires_at.toISOString() };
    store.invitaciones.push(inv);
    return inv;
  }
  const { rows } = await pool.query(
    "INSERT INTO invitaciones (consultorio_id, email, token, expires_at) VALUES ($1, $2, $3, $4) RETURNING *",
    [consultorio_id, email, token, expires_at]
  );
  return rows[0];
}

async function getInvitacion(token) {
  if (!USE_DB) return store.invitaciones.find(i => i.token === token && !i.usado && new Date(i.expires_at) > new Date()) || null;
  const { rows } = await pool.query(
    "SELECT * FROM invitaciones WHERE token = $1 AND usado = false AND expires_at > NOW()",
    [token]
  );
  return rows[0] || null;
}

async function usarInvitacion(token) {
  if (!USE_DB) { const inv = store.invitaciones.find(i => i.token === token); if (inv) inv.usado = true; return; }
  await pool.query("UPDATE invitaciones SET usado = true WHERE token = $1", [token]);
}

// ─────────────────────────────────────────────
//  CONFIG
// ─────────────────────────────────────────────

async function getConfig() {
  if (!USE_DB) return { ...store.config };
  const { rows } = await pool.query("SELECT clave, valor FROM consultorio_config");
  return Object.fromEntries(rows.map(r => [r.clave, r.valor]));
}

async function setConfig(clave, valor) {
  if (!USE_DB) { store.config[clave] = valor; return; }
  await pool.query(
    `INSERT INTO consultorio_config (clave, valor, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, updated_at = NOW()`,
    [clave, valor]
  );
}

// ─────────────────────────────────────────────
//  PATIENTS
// ─────────────────────────────────────────────

async function getPatient(telefono) {
  if (!USE_DB) return store.patients[telefono] || null;
  const { rows } = await pool.query("SELECT * FROM patients WHERE telefono = $1", [telefono]);
  return rows[0] || null;
}

async function upsertPatient({ telefono, nombre, dni, obra_social, consultorio_id = 1 }) {
  if (!USE_DB) {
    const now = new Date().toISOString();
    const existing = store.patients[telefono];
    store.patients[telefono] = {
      telefono,
      nombre:         nombre         || existing?.nombre      || null,
      dni:            dni            || existing?.dni         || null,
      obra_social:    obra_social    || existing?.obra_social || null,
      consultorio_id: existing?.consultorio_id || consultorio_id,
      modo:           existing?.modo || "bot",
      created_at:     existing?.created_at || now,
      updated_at:     now,
    };
    return store.patients[telefono];
  }
  const { rows } = await pool.query(`
    INSERT INTO patients (telefono, nombre, dni, obra_social, consultorio_id)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (telefono) DO UPDATE SET
      nombre      = COALESCE(EXCLUDED.nombre, patients.nombre),
      dni         = COALESCE(EXCLUDED.dni, patients.dni),
      obra_social = COALESCE(EXCLUDED.obra_social, patients.obra_social),
      updated_at  = NOW()
    RETURNING *
  `, [telefono, nombre || null, dni || null, obra_social || null, consultorio_id]);
  return rows[0];
}

async function updatePatientData(telefono, { nombre, dni, obra_social }) {
  if (!USE_DB) {
    const p = store.patients[telefono];
    if (!p) return null;
    if (nombre && (!p.nombre || p.nombre === "Paciente")) p.nombre = nombre;
    if (dni) p.dni = dni;
    if (obra_social) p.obra_social = obra_social;
    p.updated_at = new Date().toISOString();
    return p;
  }
  const { rows } = await pool.query(`
    UPDATE patients SET
      nombre      = CASE WHEN nombre IS NULL OR nombre = '' OR nombre = 'Paciente' THEN COALESCE($1, nombre) ELSE nombre END,
      dni         = CASE WHEN dni IS NULL OR dni = '' THEN COALESCE($2, dni) ELSE dni END,
      obra_social = CASE WHEN obra_social IS NULL OR obra_social = '' THEN COALESCE($3, obra_social) ELSE obra_social END,
      updated_at  = NOW()
    WHERE telefono = $4 RETURNING *
  `, [nombre || null, dni || null, obra_social || null, telefono]);
  return rows[0];
}

async function setPatientMode(telefono, modo) {
  if (!USE_DB) { if (store.patients[telefono]) store.patients[telefono].modo = modo; return; }
  await pool.query("UPDATE patients SET modo = $1, updated_at = NOW() WHERE telefono = $2", [modo, telefono]);
}

async function setPatientAlerta(telefono, valor) {
  if (!USE_DB) { if (store.patients[telefono]) store.patients[telefono].en_alerta = valor; return; }
  await pool.query("UPDATE patients SET en_alerta = $1 WHERE telefono = $2", [valor, telefono]);
}

async function setPatientPrimerTurno(telefono) {
  if (!USE_DB) { if (store.patients[telefono]) store.patients[telefono].primer_turno_realizado = true; return; }
  await pool.query("UPDATE patients SET primer_turno_realizado = true WHERE telefono = $1", [telefono]);
}

// Palabras de una búsqueda por nombre: "Campetella, Cecilia" → ["campetella", "cecilia"]
function palabrasBusqueda(q) {
  return String(q || "").split(/[\s,;]+/).map(w => w.trim()).filter(Boolean).slice(0, 6);
}

// opts.porPalabras: cada palabra tiene que aparecer en el nombre, en cualquier orden
// ("campetella cecilia" encuentra "Cecilia Campetella"). Sin la opción: búsqueda de siempre.
async function searchPatients(q, consultorio_id, opts = {}) {
  const palabras = opts.porPalabras ? palabrasBusqueda(q) : [];
  if (palabras.length > 1) {
    if (!USE_DB) {
      const norm = t => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      return Object.values(store.patients)
        .filter(p => (!consultorio_id || String(p.consultorio_id) === String(consultorio_id)) && palabras.every(w => norm(p.nombre).includes(norm(w))))
        .slice(0, 8);
    }
    const conds = palabras.map((_, i) => `${"translate(lower(nombre), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou')"} LIKE ${"translate(lower($" + (i + 2) + "), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou')"}`).join(" AND ");
    const { rows } = await pool.query(
      `SELECT telefono, nombre, dni, obra_social FROM patients WHERE consultorio_id = $1 AND ${conds} ORDER BY nombre LIMIT 8`,
      [consultorio_id || 1, ...palabras.map(w => `%${w}%`)]);
    return rows;
  }
  if (!USE_DB) {
    const term = q.toLowerCase();
    return Object.values(store.patients)
      .filter(p => (!consultorio_id || String(p.consultorio_id) === String(consultorio_id)) &&
        (p.nombre || "").toLowerCase().includes(term))
      .slice(0, 8);
  }
  // translate() normaliza tildes sin necesitar extensiones: "Adrian" encuentra "Adrián"
  const { rows } = await pool.query(`
    SELECT telefono, nombre, dni, obra_social FROM patients
    WHERE consultorio_id = $1
      AND translate(lower(nombre), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou')
          LIKE translate(lower($2),  'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou')
    ORDER BY nombre LIMIT 8
  `, [consultorio_id || 1, `%${q}%`]);
  return rows;
}

// ─────────────────────────────────────────────
//  PENDING TASKS
// ─────────────────────────────────────────────

async function createPendingTask({ telefono, motivo, fecha_desde, fecha_hasta, duracion_min = 30, duracion_definida = false, created_by, opciones, familiar_id = null }) {
  if (!USE_DB) return null;
  // Cancela cualquier tarea activa previa para este paciente antes de crear la nueva
  await pool.query(
    "UPDATE pending_tasks SET status = 'cancelled', updated_at = NOW() WHERE telefono = $1 AND status IN ('preview','sent','needs_doctor')",
    [telefono]
  );
  const { rows } = await pool.query(
    `INSERT INTO pending_tasks (telefono, motivo, fecha_desde, fecha_hasta, duracion_min, duracion_definida, created_by, opciones, familiar_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [telefono, motivo || null, fecha_desde || null, fecha_hasta || null, duracion_min, !!duracion_definida, created_by || null, opciones || null, familiar_id || null]
  );
  return rows[0];
}

async function getPendingTask(telefono) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "SELECT * FROM pending_tasks WHERE telefono = $1 AND status IN ('preview','sent','needs_doctor') ORDER BY created_at DESC LIMIT 1",
    [telefono]
  );
  return rows[0] || null;
}

async function updatePendingTaskStatus(id, status) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "UPDATE pending_tasks SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
    [status, id]
  );
  return rows[0] || null;
}

async function updatePendingTaskOpciones(id, opciones) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "UPDATE pending_tasks SET opciones = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
    [opciones, id]
  );
  return rows[0] || null;
}

async function getPendingTasksNeedingReview(consultorio_id = 1) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT pt.*, p.nombre AS nombre_paciente
     FROM pending_tasks pt
     JOIN patients p ON p.telefono = pt.telefono
     WHERE p.consultorio_id = $1 AND pt.status = 'needs_doctor'
     ORDER BY pt.updated_at DESC`,
    [consultorio_id]
  );
  return rows;
}

// Coordinaciones en curso: el doctor las envió y el paciente todavía no tiene turno (solo lectura, para el panel)
async function getCoordinacionesEnCurso(consultorio_id = 1) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT pt.id, pt.telefono, pt.motivo, pt.fecha_desde, pt.fecha_hasta, pt.duracion_min, pt.opciones, pt.status,
            pt.created_by, pt.created_at, pt.updated_at,
            p.nombre AS nombre_paciente, f.nombre AS familiar,
            (SELECT MAX(m.ts) FROM messages m WHERE m.telefono = pt.telefono AND m.role = 'user' AND m.ts > pt.created_at) AS respondio_at
     FROM pending_tasks pt
     JOIN patients p ON p.telefono = pt.telefono
     LEFT JOIN familiares f ON f.id = pt.familiar_id
     WHERE p.consultorio_id = $1 AND pt.status IN ('preview','sent')
     ORDER BY pt.created_at DESC`,
    [consultorio_id]
  );
  return rows;
}

// Reporte ACA / ASA: turnos registrados con ese estado en un rango (fecha del turno), con cuándo se marcaron
async function getTurnosAcaAsa(consultorio_id, desde, hasta) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT t.event_id, t.telefono, t.nombre, t.practica, t.inicio, t.origen, t.estado, t.respuesta, t.respuesta_at,
            ev.created_at AS marcado_at, ev.detalle AS marcado_detalle
     FROM turnos t
     LEFT JOIN LATERAL (SELECT e.created_at, e.detalle FROM turno_eventos e
                        WHERE e.turno_id = t.id AND e.tipo = t.estado ORDER BY e.created_at DESC LIMIT 1) ev ON true
     WHERE COALESCE(t.consultorio_id, 1) = COALESCE($1, 1) AND t.estado IN ('aca','asa')
       AND t.inicio >= $2 AND t.inicio < $3
     ORDER BY t.inicio DESC`,
    [consultorio_id || null, desde, hasta]
  );
  return rows;
}

// ─── Registro de turnos ───────────────────────────────────────
// Alta de un turno. Si ya existe (mismo evento de Calendar) no se toca.
// conEvento=false se usa en la importación inicial, para no llenar las notificaciones del día.
async function registrarTurno({ consultorio_id, event_id, telefono, nombre, practica, inicio, duracion_min, origen, detalle, conEvento = true, familiar_id = null }) {
  if (!USE_DB || !event_id) return null;
  const { rows } = await pool.query(
    `INSERT INTO turnos (consultorio_id, event_id, telefono, nombre, practica, inicio, duracion_min, origen, familiar_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (event_id) DO NOTHING RETURNING *`,
    [consultorio_id || null, event_id, telefono || null, nombre || null, practica || null, inicio || null, duracion_min || null, origen || null, familiar_id || null]
  );
  if (rows[0] && conEvento) {
    await pool.query("INSERT INTO turno_eventos (turno_id, tipo, detalle) VALUES ($1, 'agendado', $2)", [rows[0].id, detalle || null]);
    // Si la persona estaba en lista de espera, al agendar un turno nuevo sale de la lista
    if (telefono && new Date(inicio) > new Date()) {
      await cerrarListaEsperaPorTurno({ consultorio_id, telefono, familiar_id, inicio })
        .catch(e => console.error("[lista-espera] error cerrando por turno:", e.message));
    }
  }
  return rows[0] || null;
}

// ─── Lista de espera ──────────────────────────────────────────
const fechaHoraAR = d => new Date(d).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "short", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

async function cerrarListaEsperaPorTurno({ consultorio_id, telefono, familiar_id, inicio }) {
  const { rows } = await pool.query(
    `UPDATE lista_espera SET estado = 'agendado', cerrado_detalle = $4, updated_at = NOW()
     WHERE estado = 'esperando' AND COALESCE(consultorio_id, 1) = COALESCE($1, 1) AND telefono = $2 AND familiar_id IS NOT DISTINCT FROM $3
     RETURNING id`,
    [consultorio_id || null, telefono, familiar_id || null, `agendó turno para el ${fechaHoraAR(inicio)}`]);
  if (rows.length) console.log(`[lista-espera] ${telefono}${familiar_id ? ` (familiar ${familiar_id})` : ""} agendó: sale de la lista (${rows.map(r => r.id).join(", ")})`);
  return rows.length;
}

// Alta en la lista. Una sola entrada activa por persona: si ya estaba, se actualiza (rango, motivo, nota).
// libres_al_anotar: horarios que ya estaban libres al anotarlo (no cuentan como "se liberó un turno")
async function agregarListaEspera({ consultorio_id, telefono, familiar_id = null, nombre, motivo, duracion_min, fecha_desde, fecha_hasta, nota, creado_por, libres_al_anotar = [] }) {
  const vals = [consultorio_id || null, telefono, familiar_id || null, nombre || null, motivo || null, parseInt(duracion_min) || 30, fecha_desde, fecha_hasta, nota || null, creado_por || null, JSON.stringify(libres_al_anotar || [])];
  const { rows: prev } = await pool.query(
    `UPDATE lista_espera SET nombre = $4, motivo = $5, duracion_min = $6, fecha_desde = $7, fecha_hasta = $8, nota = $9, creado_por = $10,
            libres_al_anotar = $11, hueco_inicio = NULL, hueco_label = NULL, hueco_at = NULL, updated_at = NOW()
     WHERE estado = 'esperando' AND COALESCE(consultorio_id, 1) = COALESCE($1, 1) AND telefono = $2 AND familiar_id IS NOT DISTINCT FROM $3
     RETURNING *`, vals);
  if (prev.length) return { ...prev[0], actualizada: true };
  const { rows } = await pool.query(
    `INSERT INTO lista_espera (consultorio_id, telefono, familiar_id, nombre, motivo, duracion_min, fecha_desde, fecha_hasta, nota, creado_por, libres_al_anotar)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`, vals);
  return rows[0];
}

// Entradas de la lista (activas, y las cerradas de los últimos 30 días si se piden)
async function getListaEspera(consultorio_id, { conCerradas = false } = {}) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT le.*, p.nombre AS titular_nombre FROM lista_espera le LEFT JOIN patients p ON p.telefono = le.telefono
     WHERE COALESCE(le.consultorio_id, 1) = COALESCE($1, 1)
       AND (le.estado = 'esperando' OR ($2 AND le.updated_at > NOW() - INTERVAL '30 days'))
     ORDER BY (le.estado = 'esperando') DESC, le.fecha_desde, le.created_at`, [consultorio_id || null, conCerradas]);
  return rows;
}

// Activas cuyo rango incluye la fecha (YYYY-MM-DD, hora AR), por orden de llegada
async function getListaEsperaParaFecha(consultorio_id, ymd) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT * FROM lista_espera WHERE estado = 'esperando' AND COALESCE(consultorio_id, 1) = COALESCE($1, 1)
       AND fecha_desde <= $2 AND fecha_hasta >= $2 ORDER BY created_at`, [consultorio_id || null, ymd]);
  return rows;
}

async function quitarListaEspera(id, consultorio_id, detalle) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `UPDATE lista_espera SET estado = 'quitado', cerrado_detalle = $3, updated_at = NOW()
     WHERE id = $1 AND COALESCE(consultorio_id, 1) = COALESCE($2, 1) AND estado = 'esperando' RETURNING *`,
    [id, consultorio_id || null, detalle || null]);
  return rows[0] || null;
}

// El equipo descartó ofrecerle ese horario: pasa a contarse como "ya estaba libre" (no se vuelve a mostrar)
async function descartarHuecoListaEspera(id, consultorio_id, inicio) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `UPDATE lista_espera SET libres_al_anotar = COALESCE(libres_al_anotar, '[]'::jsonb) || to_jsonb($3::text), updated_at = NOW()
     WHERE id = $1 AND COALESCE(consultorio_id, 1) = COALESCE($2, 1) AND estado = 'esperando' RETURNING id`,
    [id, consultorio_id || null, new Date(inicio).toISOString()]);
  return rows[0] || null;
}

// Guarda el último hueco que se liberó para cada entrada (lo muestra el panel)
async function marcarHuecoListaEspera(huecos) {
  for (const h of huecos) {
    await pool.query("UPDATE lista_espera SET hueco_inicio = $2, hueco_label = $3, hueco_at = NOW(), updated_at = NOW() WHERE id = $1 AND estado = 'esperando'",
      [h.id, h.inicio, h.label]);
  }
}

// Cambia el estado de un turno y deja el cambio en el historial
async function cambiarEstadoTurno(event_id, estado, detalle) {
  if (!USE_DB || !event_id) return null;
  const { rows } = await pool.query(
    "UPDATE turnos SET estado = $2, updated_at = NOW() WHERE event_id = $1 RETURNING *",
    [event_id, estado]
  );
  if (rows[0]) {
    await pool.query("INSERT INTO turno_eventos (turno_id, tipo, detalle) VALUES ($1, $2, $3)", [rows[0].id, estado, detalle || null]);
  }
  return rows[0] || null;
}

// Turnos vigentes de un día (fecha AR, YYYY-MM-DD)
async function getTurnosDelDia(consultorio_id, fecha) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT t.*, CASE WHEN t.familiar_id IS NOT NULL THEN p.nombre END AS responsable
     FROM turnos t LEFT JOIN patients p ON p.telefono = t.telefono
     WHERE t.consultorio_id = $1
       AND (t.inicio AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = $2::date
       AND t.estado NOT IN ('cancelado', 'reprogramado')
     ORDER BY t.inicio`,
    [consultorio_id, fecha]
  );
  return rows;
}

// Registro de varios eventos de Calendar a la vez
async function getTurnosPorEventos(consultorio_id, event_ids) {
  if (!USE_DB || !event_ids?.length) return [];
  const { rows } = await pool.query(
    "SELECT event_id, estado, origen FROM turnos WHERE consultorio_id = $1 AND event_id = ANY($2::text[])",
    [consultorio_id, event_ids]);
  return rows;
}

async function marcarRecordatorioEnviado(event_id, detalle, wamid = null) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "UPDATE turnos SET recordatorio_enviado_at = NOW(), recordatorio_wamid = COALESCE($2, recordatorio_wamid), updated_at = NOW() WHERE event_id = $1 RETURNING *",
    [event_id, [].concat(wamid || []).filter(w => typeof w === "string").join(",") || null]);
  if (rows[0]) await pool.query("INSERT INTO turno_eventos (turno_id, tipo, detalle) VALUES ($1, 'recordatorio', $2)", [rows[0].id, detalle || null]);
  return rows[0] || null;
}

// Respuesta del paciente al recordatorio (SI → confirmado, NO → aca)
async function registrarRespuestaTurno(event_id, respuesta, estado, detalle) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    "UPDATE turnos SET respuesta = $2, respuesta_at = NOW(), estado = $3, updated_at = NOW() WHERE event_id = $1 RETURNING *",
    [event_id, respuesta, estado]);
  if (rows[0]) await pool.query("INSERT INTO turno_eventos (turno_id, tipo, detalle) VALUES ($1, $2, $3)", [rows[0].id, estado, detalle || null]);
  return rows[0] || null;
}

// Turno futuro de este teléfono con recordatorio enviado y sin respuesta (el más reciente)
async function getTurnoConRecordatorioPendiente(telefonos) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `SELECT * FROM turnos
     WHERE telefono = ANY($1::text[]) AND recordatorio_enviado_at IS NOT NULL AND respuesta IS NULL
       AND inicio > NOW() AND estado NOT IN ('cancelado', 'reprogramado', 'aca')
     ORDER BY recordatorio_enviado_at DESC LIMIT 1`,
    [[].concat(telefonos).map(String)]);
  return rows[0] || null;
}

// ¿El paciente ya tiene un turno futuro vigente en el registro? (para no confundir "hablar de su turno" con confirmar uno nuevo)
async function tieneTurnoFuturo(telefonos) {
  if (!USE_DB) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM turnos WHERE (telefono = ANY($1::text[]) OR familiar_id IN (SELECT familiar_id FROM familiar_titulares WHERE telefono_titular = ANY($1::text[]))) AND inicio > NOW()
       AND estado NOT IN ('cancelado', 'reprogramado', 'aca', 'asa') LIMIT 1`,
    [[].concat(telefonos).map(String)]);
  return rows.length > 0;
}

// Turnos futuros con recordatorio enviado y sin respuesta de estos teléfonos o de las personas a su cargo
// (el recordatorio de un integrante del grupo les llega a todos sus titulares)
async function getTurnosConRecordatorioPendiente(telefonos) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT * FROM turnos
     WHERE (telefono = ANY($1::text[]) OR familiar_id IN (SELECT familiar_id FROM familiar_titulares WHERE telefono_titular = ANY($1::text[]))) AND recordatorio_enviado_at IS NOT NULL AND respuesta IS NULL
       AND inicio > NOW() AND estado NOT IN ('cancelado', 'reprogramado', 'aca')
     ORDER BY recordatorio_enviado_at DESC`,
    [[].concat(telefonos).map(String)]);
  return rows;
}

// Turnos confirmados a los que se les volvió a mandar el recordatorio después de la respuesta (últimas 48 hs)
async function getTurnosConfirmadosReRecordados(telefonos) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT * FROM turnos
     WHERE (telefono = ANY($1::text[]) OR familiar_id IN (SELECT familiar_id FROM familiar_titulares WHERE telefono_titular = ANY($1::text[])))
       AND estado = 'confirmado' AND inicio > NOW() AND respuesta_at IS NOT NULL
       AND recordatorio_enviado_at > respuesta_at AND recordatorio_enviado_at > NOW() - INTERVAL '48 hours'
     ORDER BY recordatorio_enviado_at DESC`,
    [[].concat(telefonos).map(String)]);
  return rows;
}

// ─── Grupo familiar ───────────────────────────────────────────
// familiares = personas (sin WhatsApp propio), identificadas por DNI único por consultorio.
// familiar_titulares = vínculos persona ↔ titular (un hijo puede estar a cargo del padre y de la madre).
const normDni = d => String(d || "").replace(/\D/g, "") || null;
const TURNOS_PERSONA = `(SELECT COUNT(*)::int FROM turnos t WHERE t.familiar_id = f.id AND t.estado NOT IN ('cancelado', 'reprogramado'))`;

// Personas a cargo de un titular
async function getFamiliares(telefono_titular) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT f.*, ${TURNOS_PERSONA} AS turnos,
            (SELECT COALESCE(json_agg(json_build_object('telefono', p2.telefono, 'nombre', p2.nombre) ORDER BY p2.nombre), '[]'::json)
               FROM familiar_titulares l2 JOIN patients p2 ON p2.telefono = l2.telefono_titular
              WHERE l2.familiar_id = f.id AND l2.telefono_titular <> $1) AS otros_titulares
     FROM familiar_titulares l JOIN familiares f ON f.id = l.familiar_id
     WHERE l.telefono_titular = $1 ORDER BY f.nombre`, [telefono_titular]);
  return rows;
}

async function getFamiliar(id) {
  if (!USE_DB || !id) return null;
  const { rows } = await pool.query("SELECT * FROM familiares WHERE id = $1", [id]);
  return rows[0] || null;
}

async function getFamiliarPorDni(consultorio_id, dni) {
  const d = normDni(dni);
  if (!USE_DB || !d) return null;
  const { rows } = await pool.query("SELECT * FROM familiares WHERE COALESCE(consultorio_id, 1) = $1 AND dni = $2", [consultorio_id || 1, d]);
  return rows[0] || null;
}

// Titulares (teléfono y nombre) de una persona
async function getTitularesDeFamiliar(familiar_id) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT l.telefono_titular AS telefono, p.nombre FROM familiar_titulares l
     JOIN patients p ON p.telefono = l.telefono_titular WHERE l.familiar_id = $1 ORDER BY l.created_at`, [familiar_id]);
  return rows;
}

async function esTitularDe(familiar_id, telefonos) {
  if (!USE_DB || !familiar_id) return false;
  const { rows } = await pool.query(
    "SELECT 1 FROM familiar_titulares WHERE familiar_id = $1 AND telefono_titular = ANY($2::text[])",
    [familiar_id, [].concat(telefonos).map(String)]);
  return rows.length > 0;
}

// Crea la persona y la vincula al titular
async function addFamiliar({ telefono_titular, consultorio_id, nombre, dni, obra_social, creado_por }) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `INSERT INTO familiares (telefono_titular, consultorio_id, nombre, dni, obra_social, creado_por)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [telefono_titular, consultorio_id || null, nombre, normDni(dni), obra_social || null, creado_por || null]);
  await vincularFamiliar(rows[0].id, telefono_titular, creado_por);
  return rows[0];
}

async function vincularFamiliar(familiar_id, telefono_titular, creado_por) {
  if (!USE_DB) return null;
  await pool.query(
    "INSERT INTO familiar_titulares (familiar_id, telefono_titular, creado_por) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [familiar_id, telefono_titular, creado_por || null]);
}

// Saca a la persona del grupo de un titular. Si no queda a cargo de nadie, se elimina.
async function desvincularFamiliar(familiar_id, telefono_titular) {
  if (!USE_DB) return { ok: false };
  const { rowCount } = await pool.query("DELETE FROM familiar_titulares WHERE familiar_id = $1 AND telefono_titular = $2", [familiar_id, telefono_titular]);
  if (!rowCount) return { ok: false };
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM familiar_titulares WHERE familiar_id = $1", [familiar_id]);
  if (rows[0].n === 0) { await pool.query("DELETE FROM familiares WHERE id = $1", [familiar_id]); return { ok: true, eliminada: true }; }
  return { ok: true, eliminada: false };
}

// soloVacios: solo completa campos vacíos (lo usa Mía); el panel puede editar todo
async function updateFamiliar(id, { nombre, dni, obra_social }, { soloVacios = false } = {}) {
  if (!USE_DB) return null;
  const sets = ["updated_at = NOW()"], vals = [];
  const campo = (col, val) => {
    if (val === undefined) return;
    vals.push(val === "" ? null : val);
    sets.push(soloVacios ? `${col} = COALESCE(NULLIF(${col}, ''), $${vals.length})` : `${col} = $${vals.length}`);
  };
  if (nombre !== undefined && String(nombre).trim()) campo("nombre", String(nombre).trim());
  campo("dni", dni === undefined ? undefined : normDni(dni));
  campo("obra_social", obra_social === undefined ? undefined : (obra_social ? String(obra_social).trim() : null));
  vals.push(id);
  const { rows } = await pool.query(`UPDATE familiares SET ${sets.join(", ")} WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] || null;
}

async function deleteFamiliar(id) {
  if (!USE_DB) return false;
  const { rowCount } = await pool.query("DELETE FROM familiares WHERE id = $1", [id]);
  return rowCount > 0;
}

// Turnos futuros vigentes de estas personas (para que cualquiera de sus titulares los vea)
async function getEventosFuturosDeFamiliares(ids) {
  if (!USE_DB || !ids?.length) return [];
  const { rows } = await pool.query(
    `SELECT event_id FROM turnos WHERE familiar_id = ANY($1::int[]) AND inicio > NOW()
       AND estado NOT IN ('cancelado', 'reprogramado', 'aca', 'asa')`, [ids]);
  return rows.map(r => r.event_id);
}

// Turno al que pertenece un mensaje de recordatorio (para respuestas tardías)
async function getTurnoPorWamid(wamid) {
  if (!USE_DB || !wamid) return null;
  const { rows } = await pool.query(
    "SELECT * FROM turnos WHERE $1 = ANY(string_to_array(recordatorio_wamid, ',')) LIMIT 1", [wamid]);
  return rows[0] || null;
}

// Titulares que tienen al menos una persona a cargo, con su grupo
async function getGruposFamiliares(consultorio_id) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT p.telefono, p.nombre, p.obra_social,
            json_agg(json_build_object(
              'id', f.id, 'nombre', f.nombre, 'dni', f.dni, 'obra_social', f.obra_social,
              'creado_por', l.creado_por, 'created_at', l.created_at, 'turnos', ${TURNOS_PERSONA},
              'otros_titulares', (SELECT COALESCE(json_agg(p2.nombre ORDER BY p2.nombre), '[]'::json)
                                    FROM familiar_titulares l2 JOIN patients p2 ON p2.telefono = l2.telefono_titular
                                   WHERE l2.familiar_id = f.id AND l2.telefono_titular <> p.telefono)
            ) ORDER BY f.nombre) AS familiares
     FROM familiar_titulares l
     JOIN familiares f ON f.id = l.familiar_id
     JOIN patients p ON p.telefono = l.telefono_titular
     WHERE COALESCE(p.consultorio_id, 1) = $1
     GROUP BY p.telefono, p.nombre, p.obra_social
     ORDER BY p.nombre`, [consultorio_id]);
  return rows;
}

// Búsqueda por nombre o DNI de personas a cargo (panel y Admin Mía), sin distinguir tildes. Una fila por titular.
async function searchFamiliares(q, consultorio_id, opts = {}) {
  if (!USE_DB) return [];
  const palabras = opts.porPalabras ? palabrasBusqueda(q) : [];
  if (palabras.length > 1) {
    const conds = palabras.map((_, i) => `translate(lower(f.nombre), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou') LIKE '%' || translate(lower($${i + 2}), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou') || '%'`).join(" AND ");
    const { rows } = await pool.query(
      `SELECT f.id AS familiar_id, f.nombre, f.dni, f.obra_social, l.telefono_titular AS telefono, p.nombre AS titular_nombre
       FROM familiar_titulares l
       JOIN familiares f ON f.id = l.familiar_id
       JOIN patients p ON p.telefono = l.telefono_titular
       WHERE COALESCE(p.consultorio_id, 1) = $1 AND ${conds}
       ORDER BY f.nombre, p.nombre LIMIT 12`, [consultorio_id, ...palabras]);
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT f.id AS familiar_id, f.nombre, f.dni, f.obra_social, l.telefono_titular AS telefono, p.nombre AS titular_nombre
     FROM familiar_titulares l
     JOIN familiares f ON f.id = l.familiar_id
     JOIN patients p ON p.telefono = l.telefono_titular
     WHERE COALESCE(p.consultorio_id, 1) = $1
       AND (translate(lower(f.nombre), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou')
              LIKE '%' || translate(lower($2), 'áéíóúüñàèìòùâêîôû', 'aeiouunaeiouaeiou') || '%'
            OR (f.dni IS NOT NULL AND length(regexp_replace($2, '\\D', '', 'g')) >= 6 AND f.dni = regexp_replace($2, '\\D', '', 'g')))
     ORDER BY f.nombre, p.nombre LIMIT 12`, [consultorio_id, q]);
  return rows;
}

// Novedades de turnos de un día (fecha AR): altas, cancelaciones, confirmaciones, ACA, ASA, etc.
async function getNovedadesDelDia(consultorio_id, fecha) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT te.id, te.tipo, te.detalle, te.created_at,
            t.event_id, t.nombre, t.telefono, t.practica, t.inicio, t.estado,
            CASE WHEN t.familiar_id IS NOT NULL THEN p.nombre END AS responsable
     FROM turno_eventos te
     JOIN turnos t ON t.id = te.turno_id
     LEFT JOIN patients p ON p.telefono = t.telefono
     WHERE t.consultorio_id = $1
       AND (te.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = $2::date
     ORDER BY te.created_at DESC`,
    [consultorio_id, fecha]);
  return rows;
}

async function getTurnoByEvent(event_id) {
  if (!USE_DB || !event_id) return null;
  const { rows } = await pool.query("SELECT * FROM turnos WHERE event_id = $1", [event_id]);
  return rows[0] || null;
}

// Borra al paciente y todo lo que cuelga de su teléfono, en una sola transacción.
// No toca Google Calendar ni el historial del equipo con Mía.
async function deletePatientCascade(telefono, consultorio_id) {
  if (!USE_DB) {
    const existia = !!store.patients[telefono];
    delete store.patients[telefono]; delete store.messages[telefono]; delete store.claudeHistory[telefono];
    return existia;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT telefono FROM patients WHERE telefono = $1 AND consultorio_id = $2", [telefono, consultorio_id]);
    if (!rows.length) { await client.query("ROLLBACK"); return false; }
    await client.query("DELETE FROM messages       WHERE telefono = $1", [telefono]);
    await client.query("DELETE FROM claude_history WHERE telefono = $1", [telefono]);
    await client.query("DELETE FROM pending_tasks  WHERE telefono = $1", [telefono]);
    await client.query("DELETE FROM lista_espera   WHERE telefono = $1", [telefono]);
    await client.query("DELETE FROM familiar_titulares WHERE telefono_titular = $1", [telefono]);
    await client.query("DELETE FROM familiares f WHERE NOT EXISTS (SELECT 1 FROM familiar_titulares l WHERE l.familiar_id = f.id)");
    await client.query("DELETE FROM patients       WHERE telefono = $1", [telefono]);
    await client.query("COMMIT");
    return true;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function addAdminMiaLog({ consultorio_id, canal, usuario, mensaje, respuesta, acciones, pending_task_id, telefono_paciente }) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `INSERT INTO admin_mia_log (consultorio_id, canal, usuario, mensaje, respuesta, acciones, pending_task_id, telefono_paciente)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [consultorio_id || null, canal || null, usuario || null, mensaje || null, respuesta || null,
     JSON.stringify(acciones || []), pending_task_id || null, telefono_paciente || null]
  );
  return rows[0];
}

// Historial del equipo con Mía, con el estado actual de la coordinación que generó cada mensaje
async function getAdminMiaLog(consultorio_id, limit = 200) {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    `SELECT l.*, pt.status AS coordinacion_status, pt.motivo AS coordinacion_motivo,
            pt.opciones AS coordinacion_opciones, p.nombre AS nombre_paciente
     FROM admin_mia_log l
     LEFT JOIN pending_tasks pt ON pt.id = l.pending_task_id
     LEFT JOIN patients p ON p.telefono = l.telefono_paciente
     WHERE l.consultorio_id = $1
     ORDER BY l.created_at DESC
     LIMIT $2`,
    [consultorio_id, limit]
  );
  return rows;
}

async function bulkImportPatients(contacts, consultorio_id = 1) {
  // contacts: [{ nombre, telefono, is_active }]
  // Returns { imported, skipped }
  if (!USE_DB) return { imported: 0, skipped: contacts.length };
  let imported = 0, skipped = 0;
  for (const c of contacts) {
    try {
      const { rowCount } = await pool.query(`
        INSERT INTO patients (telefono, nombre, is_active, source, consultorio_id)
        VALUES ($1, $2, $3, 'vcf', $4)
        ON CONFLICT (telefono) DO NOTHING
      `, [c.telefono, c.nombre, c.is_active, consultorio_id]);
      if (rowCount > 0) imported++; else skipped++;
    } catch {
      skipped++;
    }
  }
  return { imported, skipped };
}

async function updatePatientFull(oldTelefono, { nombre, telefono: newTelefono, obra_social, dni, is_active }, consultorio_id = 1) {
  // Permite cambiar el teléfono (que es PK) usando una transacción
  if (!USE_DB) return null;
  const tel = (newTelefono || oldTelefono).trim();
  if (tel !== oldTelefono) {
    // Cambio de teléfono: mover el registro en una transacción
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        INSERT INTO patients (telefono, nombre, dni, obra_social, is_active, source, consultorio_id, modo, created_at, updated_at)
        SELECT $1, COALESCE($2, nombre), COALESCE($3, dni), COALESCE($4, obra_social), $5, source, consultorio_id, modo, created_at, NOW()
        FROM patients WHERE telefono = $6
        ON CONFLICT (telefono) DO NOTHING
      `, [tel, nombre || null, dni || null, obra_social || null, is_active !== undefined ? is_active : true, oldTelefono]);
      await client.query("UPDATE messages      SET telefono = $1 WHERE telefono = $2", [tel, oldTelefono]);
      await client.query("UPDATE claude_history SET telefono = $1 WHERE telefono = $2", [tel, oldTelefono]);
      await client.query("UPDATE familiar_titulares SET telefono_titular = $1 WHERE telefono_titular = $2", [tel, oldTelefono]);
      await client.query("UPDATE familiares SET telefono_titular = $1 WHERE telefono_titular = $2", [tel, oldTelefono]);
      await client.query("UPDATE lista_espera SET telefono = $1 WHERE telefono = $2", [tel, oldTelefono]);
      await client.query("DELETE FROM patients WHERE telefono = $1", [oldTelefono]);
      await client.query("COMMIT");
      const { rows } = await pool.query("SELECT * FROM patients WHERE telefono = $1", [tel]);
      return rows[0] || null;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  // Sin cambio de teléfono: UPDATE simple
  const sets = ["updated_at = NOW()"];
  const vals = [];
  let i = 1;
  if (nombre      !== undefined) { sets.push(`nombre      = $${i++}`); vals.push(nombre || null); }
  if (obra_social !== undefined) { sets.push(`obra_social = $${i++}`); vals.push(obra_social || null); }
  if (dni         !== undefined) { sets.push(`dni         = $${i++}`); vals.push(dni || null); }
  if (is_active   !== undefined) { sets.push(`is_active   = $${i++}`); vals.push(is_active); }
  vals.push(oldTelefono);
  const { rows } = await pool.query(
    `UPDATE patients SET ${sets.join(", ")} WHERE telefono = $${i} RETURNING *`, vals
  );
  return rows[0] || null;
}

async function getAllPatients(consultorio_id) {
  if (!USE_DB) {
    const todos = Object.values(store.patients);
    const filtrados = consultorio_id
      ? todos.filter(p => !p.consultorio_id || String(p.consultorio_id) === String(consultorio_id))
      : todos;
    return filtrados.map(p => ({
      ...p, total_mensajes: (store.messages[p.telefono] || []).length,
    })).sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  }
  const { rows } = await pool.query(`
    SELECT p.*, COUNT(m.id)::int AS total_mensajes
    FROM patients p LEFT JOIN messages m ON m.telefono = p.telefono
    WHERE p.consultorio_id = $1
    GROUP BY p.telefono HAVING COUNT(m.id) > 0 ORDER BY p.updated_at DESC
  `, [consultorio_id || 1]);
  return rows;
}

// ─────────────────────────────────────────────
//  MESSAGES
// ─────────────────────────────────────────────

async function addMessage(telefono, role, text, ts, es_manual = false, sent_by = null) {
  if (!USE_DB) {
    if (!store.messages[telefono]) store.messages[telefono] = [];
    store.messages[telefono].push({ role, text, ts: ts || new Date().toISOString(), es_manual, sent_by });
    return;
  }
  await pool.query(
    "INSERT INTO messages (telefono, role, text, ts, es_manual, sent_by) VALUES ($1, $2, $3, $4, $5, $6)",
    [telefono, role, text, ts || new Date().toISOString(), es_manual, sent_by]
  );
  await pool.query("UPDATE patients SET updated_at = NOW() WHERE telefono = $1", [telefono]).catch(() => {});
}

// Fecha del mensaje anterior al último (el último es el que acaba de entrar)
async function getActividadPrevia(telefono) {
  if (!USE_DB) {
    const msgs = store.messages[telefono] || [];
    return msgs.length >= 2 ? new Date(msgs[msgs.length - 2].ts) : null;
  }
  const { rows } = await pool.query("SELECT ts FROM messages WHERE telefono = $1 ORDER BY id DESC OFFSET 1 LIMIT 1", [telefono]);
  return rows[0]?.ts ? new Date(rows[0].ts) : null;
}

async function getMessages(telefono) {
  if (!USE_DB) return store.messages[telefono] || [];
  const { rows } = await pool.query("SELECT role, text, ts, es_manual, sent_by FROM messages WHERE telefono = $1 ORDER BY id ASC", [telefono]);
  return rows;
}

async function clearMessages(telefono) {
  if (!USE_DB) { store.messages[telefono] = []; return; }
  await pool.query("DELETE FROM messages WHERE telefono = $1", [telefono]);
}

// ─────────────────────────────────────────────
//  CLAUDE HISTORY
// ─────────────────────────────────────────────

async function getClaudeHistory(telefono) {
  if (!USE_DB) return store.claudeHistory[telefono] || [];
  const { rows } = await pool.query("SELECT history FROM claude_history WHERE telefono = $1", [telefono]);
  return rows[0]?.history || [];
}

async function saveClaudeHistory(telefono, history) {
  if (!USE_DB) { store.claudeHistory[telefono] = history; return; }
  await pool.query(
    `INSERT INTO claude_history (telefono, history) VALUES ($1, $2)
     ON CONFLICT (telefono) DO UPDATE SET history = EXCLUDED.history`,
    [telefono, JSON.stringify(history)]
  );
}

async function clearClaudeHistory(telefono) {
  if (!USE_DB) { store.claudeHistory[telefono] = []; return; }
  await pool.query("DELETE FROM claude_history WHERE telefono = $1", [telefono]);
}

// ─────────────────────────────────────────────
//  COBERTURAS
// ─────────────────────────────────────────────

async function getCoberturas() {
  if (!USE_DB) return [];
  const { rows } = await pool.query(
    "SELECT * FROM coberturas WHERE activa = true ORDER BY obra_social ASC"
  );
  return rows;
}

async function createCobertura({ obra_social, descuento_pct, primera_consulta_only }) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `INSERT INTO coberturas (obra_social, descuento_pct, primera_consulta_only)
     VALUES ($1, $2, $3) RETURNING *`,
    [obra_social, descuento_pct || 0, primera_consulta_only || false]
  );
  return rows[0];
}

async function updateCobertura(id, campos) {
  if (!USE_DB) return null;
  const sets = [], vals = [];
  let i = 1;
  if (campos.obra_social            !== undefined) { sets.push(`obra_social = $${i++}`);             vals.push(campos.obra_social); }
  if (campos.descuento_pct          !== undefined) { sets.push(`descuento_pct = $${i++}`);           vals.push(campos.descuento_pct); }
  if (campos.primera_consulta_only  !== undefined) { sets.push(`primera_consulta_only = $${i++}`);   vals.push(campos.primera_consulta_only); }
  if (!sets.length) return null;
  vals.push(id);
  const { rows } = await pool.query(
    `UPDATE coberturas SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`, vals
  );
  return rows[0];
}

async function deleteCobertura(id) {
  if (!USE_DB) return;
  await pool.query("UPDATE coberturas SET activa = false WHERE id = $1", [id]);
}

// ─────────────────────────────────────────────
//  PRÁCTICAS
// ─────────────────────────────────────────────

async function getPracticas(filtro) {
  // filtro: undefined = todas activas, "agente" = solo para_agente, "turno_directo" = solo para_turno_directo
  if (!USE_DB) return [];
  let where = "activa = true";
  if (filtro === "agente") where += " AND para_agente = true";
  if (filtro === "turno_directo") where += " AND para_turno_directo = true";
  const { rows } = await pool.query(
    `SELECT * FROM practicas WHERE ${where} ORDER BY orden ASC, id ASC`
  );
  return rows;
}

async function createPractica({ nombre, duracion_min, precio, moneda, requiere, para_agente, para_turno_directo }) {
  if (!USE_DB) return null;
  const { rows } = await pool.query(
    `INSERT INTO practicas (nombre, duracion_min, precio, moneda, requiere, para_agente, para_turno_directo)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [nombre, duracion_min || 30, parseInt(precio) || 0,
     moneda === 'USD' ? 'USD' : 'ARS', requiere || null,
     para_agente !== false, para_turno_directo !== false]
  );
  return rows[0];
}

async function updatePractica(id, campos) {
  if (!USE_DB) { console.log("[updatePractica] sin DB, modo memoria"); return null; }
  const sets = [];
  const vals = [];
  let i = 1;
  if (campos.nombre             !== undefined) { sets.push(`nombre = $${i++}`);            vals.push(campos.nombre); }
  if (campos.duracion_min       !== undefined) { sets.push(`duracion_min = $${i++}`);      vals.push(campos.duracion_min); }
  if (campos.precio             !== undefined) { sets.push(`precio = $${i++}`);            vals.push(parseInt(campos.precio) || 0); }
  if (campos.requiere           !== undefined) { sets.push(`requiere = $${i++}`);           vals.push(campos.requiere || null); }
  if (campos.para_agente        !== undefined) { sets.push(`para_agente = $${i++}`);       vals.push(campos.para_agente); }
  if (campos.para_turno_directo !== undefined) { sets.push(`para_turno_directo = $${i++}`); vals.push(campos.para_turno_directo); }
  if (campos.moneda             !== undefined) { sets.push(`moneda = $${i++}`);             vals.push(campos.moneda === 'USD' ? 'USD' : 'ARS'); }
  console.log("[updatePractica] sets:", sets, "vals:", vals, "id:", id);
  if (!sets.length) { console.log("[updatePractica] nada que actualizar"); return null; }
  vals.push(id);
  const query = `UPDATE practicas SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`;
  console.log("[updatePractica] query:", query);
  const { rows } = await pool.query(query, vals);
  console.log("[updatePractica] rows:", rows);
  return rows[0];
}

async function deletePractica(id) {
  if (!USE_DB) return;
  // Soft delete — marcar como inactiva
  await pool.query("UPDATE practicas SET activa = false WHERE id = $1", [id]);
}

// ─────────────────────────────────────────────
//  PERFILES DE INTEGRACIÓN
// ─────────────────────────────────────────────
// Campos que se guardan cifrados y se devuelven en claro solo en getActiveProfile.
const CAMPOS_CREDENCIAL = [
  "whatsapp_phone_number_id", "whatsapp_token", "whatsapp_verify_token",
  "google_service_account_json", "calendar_id",
];

function cifrarCredenciales(data) {
  const out = {};
  for (const c of CAMPOS_CREDENCIAL) out[c] = encrypt(data[c]);
  return out;
}

function descifrarPerfil(row) {
  if (!row) return null;
  const out = { ...row };
  for (const c of CAMPOS_CREDENCIAL) out[c] = decrypt(row[c]);
  return out;
}

// Devuelve el perfil sin credenciales en claro: solo si cada campo está seteado.
function resumirPerfil(row) {
  if (!row) return null;
  const configurado = {};
  for (const c of CAMPOS_CREDENCIAL) configurado[c] = !!row[c];
  return {
    id: row.id, consultorio_id: row.consultorio_id, nombre: row.nombre,
    activo: !!row.activo, created_at: row.created_at, updated_at: row.updated_at,
    claude_model:    row.claude_model || "claude-haiku-4-5",
    calendar_gmail:  row.calendar_gmail || null,
    configurado,
  };
}

async function getProfiles(consultorio_id) {
  if (!USE_DB) {
    return store.profiles
      .filter(p => String(p.consultorio_id) === String(consultorio_id))
      .map(resumirPerfil);
  }
  const { rows } = await pool.query(
    "SELECT * FROM integration_profiles WHERE consultorio_id = $1 ORDER BY created_at ASC",
    [consultorio_id]
  );
  return rows.map(resumirPerfil);
}

async function getActiveProfile(consultorio_id) {
  if (!USE_DB) {
    const p = store.profiles.find(
      p => String(p.consultorio_id) === String(consultorio_id) && p.activo
    );
    return descifrarPerfil(p);
  }
  const { rows } = await pool.query(
    "SELECT * FROM integration_profiles WHERE consultorio_id = $1 AND activo = true LIMIT 1",
    [consultorio_id]
  );
  return descifrarPerfil(rows[0]);
}

// Devuelve el perfil con credenciales en claro. Uso interno (editar/validar).
async function getProfileById(id) {
  if (!USE_DB) return descifrarPerfil(store.profiles.find(p => String(p.id) === String(id)));
  const { rows } = await pool.query("SELECT * FROM integration_profiles WHERE id = $1", [id]);
  return descifrarPerfil(rows[0]);
}

async function createProfile(data) {
  const cif = cifrarCredenciales(data);
  if (!USE_DB) {
    const row = {
      id: store.profiles.length + 1,
      consultorio_id: data.consultorio_id,
      nombre: data.nombre,
      activo: !!data.activo,
      ...cif,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    if (row.activo) {
      store.profiles.forEach(p => {
        if (String(p.consultorio_id) === String(row.consultorio_id)) p.activo = false;
      });
    }
    store.profiles.push(row);
    return resumirPerfil(row);
  }
  // Un solo perfil activo por consultorio
  if (data.activo) {
    await pool.query(
      "UPDATE integration_profiles SET activo = false WHERE consultorio_id = $1",
      [data.consultorio_id]
    );
  }
  const { rows } = await pool.query(
    `INSERT INTO integration_profiles
       (consultorio_id, nombre, activo, whatsapp_phone_number_id, whatsapp_token,
        whatsapp_verify_token, google_service_account_json, calendar_id, claude_model, calendar_gmail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [data.consultorio_id, data.nombre, !!data.activo,
     cif.whatsapp_phone_number_id, cif.whatsapp_token, cif.whatsapp_verify_token,
     cif.google_service_account_json, cif.calendar_id,
     data.claude_model || "claude-haiku-4-5",
     data.calendar_gmail || null]
  );
  return resumirPerfil(rows[0]);
}

async function updateProfile(id, data) {
  const sets = [], vals = [];
  let i = 1;
  if (data.nombre !== undefined) { sets.push(`nombre = $${i++}`); vals.push(data.nombre); }
  if (data.claude_model !== undefined) { sets.push(`claude_model = $${i++}`); vals.push(data.claude_model); }
  if (data.calendar_gmail !== undefined) { sets.push(`calendar_gmail = $${i++}`); vals.push(data.calendar_gmail || null); }
  for (const c of CAMPOS_CREDENCIAL) {
    // undefined = no se tocó. "" = se quiere borrar el valor.
    if (data[c] !== undefined) { sets.push(`${c} = $${i++}`); vals.push(encrypt(data[c])); }
  }
  if (!sets.length) return null;

  if (!USE_DB) {
    const row = store.profiles.find(p => String(p.id) === String(id));
    if (!row) return null;
    if (data.nombre !== undefined) row.nombre = data.nombre;
    if (data.claude_model !== undefined) row.claude_model = data.claude_model;
    if (data.calendar_gmail !== undefined) row.calendar_gmail = data.calendar_gmail || null;
    for (const c of CAMPOS_CREDENCIAL) if (data[c] !== undefined) row[c] = encrypt(data[c]);
    row.updated_at = new Date().toISOString();
    return resumirPerfil(row);
  }
  sets.push("updated_at = NOW()");
  vals.push(id);
  const { rows } = await pool.query(
    `UPDATE integration_profiles SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`, vals
  );
  return resumirPerfil(rows[0]);
}

async function activateProfile(id, consultorio_id) {
  if (!USE_DB) {
    const row = store.profiles.find(p => String(p.id) === String(id));
    if (!row) return null;
    store.profiles.forEach(p => {
      if (String(p.consultorio_id) === String(consultorio_id)) p.activo = false;
    });
    row.activo = true;
    return resumirPerfil(row);
  }
  await pool.query(
    "UPDATE integration_profiles SET activo = false WHERE consultorio_id = $1",
    [consultorio_id]
  );
  const { rows } = await pool.query(
    `UPDATE integration_profiles SET activo = true, updated_at = NOW()
     WHERE id = $1 AND consultorio_id = $2 RETURNING *`,
    [id, consultorio_id]
  );
  return resumirPerfil(rows[0]);
}

async function deleteProfile(id) {
  if (!USE_DB) {
    const idx = store.profiles.findIndex(p => String(p.id) === String(id));
    if (idx >= 0) store.profiles.splice(idx, 1);
    return;
  }
  await pool.query("DELETE FROM integration_profiles WHERE id = $1", [id]);
}

module.exports = {
  initDB,
  // pending tasks
  createPendingTask, getPendingTask, updatePendingTaskStatus, updatePendingTaskOpciones, getPendingTasksNeedingReview, getCoordinacionesEnCurso, getTurnosAcaAsa,
  // historial del equipo con Mía
  addAdminMiaLog, getAdminMiaLog, deletePatientCascade,
  // registro de turnos
  registrarTurno, cambiarEstadoTurno, getTurnoByEvent, getTurnosDelDia, marcarRecordatorioEnviado, getTurnosConfirmadosReRecordados,
  registrarRespuestaTurno, getTurnoConRecordatorioPendiente, getTurnosConRecordatorioPendiente, tieneTurnoFuturo, getTurnosPorEventos,
  // lista de espera
  agregarListaEspera, getListaEspera, getListaEsperaParaFecha, quitarListaEspera, marcarHuecoListaEspera, descartarHuecoListaEspera, cerrarListaEsperaPorTurno, getNovedadesDelDia,
  // grupo familiar
  getFamiliares, getFamiliar, addFamiliar, updateFamiliar, deleteFamiliar, getGruposFamiliares, searchFamiliares,
  getFamiliarPorDni, getTitularesDeFamiliar, esTitularDe, vincularFamiliar, desvincularFamiliar,
  getEventosFuturosDeFamiliares, getTurnoPorWamid, normDni,
  // vcf import + patient update
  bulkImportPatients, updatePatientFull,
  // auth
  createConsultorio, getConsultorio,
  createUser, getUserByEmail, updateUserConsultorio, getUsersByConsultorio, updateTeamMember, getUserByTelefono,
  createInvitacion, getInvitacion, usarInvitacion,
  // coberturas
  getCoberturas, createCobertura, updateCobertura, deleteCobertura,
  // practicas
  getPracticas, createPractica, updatePractica, deletePractica,
  // config
  getConfig, setConfig,
  // patients
  getPatient, upsertPatient, updatePatientData, setPatientMode, setPatientAlerta, setPatientPrimerTurno, getAllPatients, searchPatients,
  // messages
  addMessage, getMessages, clearMessages,
  // claude history
  getClaudeHistory, saveClaudeHistory, clearClaudeHistory, getActividadPrevia,
  // perfiles de integración
  getProfiles, getActiveProfile, getProfileById,
  createProfile, updateProfile, activateProfile, deleteProfile,
  // cifrado
  encrypt, decrypt,
  // acceso directo al pool para queries puntuales
  pool,
};
