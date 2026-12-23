const { google } = require("googleapis");
const path = require("path");
const config = require(path.join(__dirname, "config/consultorio.json"));

// Las credenciales llegan desde el perfil de integración activo. Las env vars
// quedan solo como fallback para cuando todavía no hay ningún perfil cargado.
function resolverCreds(creds = {}) {
  const sa = creds.google_service_account_json || process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const calendarId = creds.calendar_id || process.env.CALENDAR_ID_DR_DIEGO;
  if (!sa) throw new Error("No hay Service Account de Google configurada (ni en el perfil activo ni en env)");
  if (!calendarId) throw new Error("No hay Calendar ID configurado (ni en el perfil activo ni en env)");
  return { sa, calendarId };
}

function getAuthClient(sa) {
  const credentials = typeof sa === "string" ? JSON.parse(sa) : sa;
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
}

/**
 * Busca eventos futuros que contengan un teléfono o DNI en la descripción.
 * Usado para reconstruir el perfil del paciente al reiniciar el backend.
 */
async function findPatientByIdentifier(telefono, dni, creds) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  const ahora = new Date();
  // Buscar desde hace 1 año para encontrar turnos pasados también
  const desde = new Date(ahora);
  desde.setFullYear(desde.getFullYear() - 1);

  const { data } = await calendar.events.list({
    calendarId: CALENDAR_ID,
    timeMin: desde.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 100,
  });

  const eventos = data.items || [];

  for (const ev of eventos) {
    const desc = ev.description || "";
    const matchTel = telefono && desc.includes(`Teléfono: ${telefono}`);
    const matchDni = dni && desc.includes(`DNI: ${dni}`);

    if (matchTel || matchDni) {
      // Extraer datos del paciente de la descripción del evento
      const extraer = (campo) => {
        const match = desc.match(new RegExp(`${campo}: (.+)`));
        return match ? match[1].trim() : null;
      };

      // Turno de una persona del grupo familiar: el teléfono es del responsable, no del paciente
      const responsable = extraer("Responsable");
      if (responsable) return { nombre: responsable, telefono: extraer("Teléfono"), dni: null, obra_social: null };
      return {
        nombre:      extraer("Paciente"),
        telefono:    extraer("Teléfono"),
        dni:         extraer("DNI"),
        obra_social: extraer("Obra social"),
      };
    }
  }

  return null; // no encontrado
}

/**
 * Busca turnos futuros de un paciente por teléfono o DNI.
 */
async function getPatientAppointments(telefono, dni, creds, extraEventIds = []) {
  const extra = new Set(extraEventIds || []);
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  // Traer todos los eventos con paginación (el límite por página es 2500)
  let eventos = [];
  let pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId: CALENDAR_ID,
      timeMin: new Date().toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 2500,
      ...(pageToken ? { pageToken } : {}),
    });
    eventos = eventos.concat(data.items || []);
    pageToken = data.nextPageToken;
  } while (pageToken);
  console.log(`[getPatientAppointments] buscando tel=${telefono} dni=${dni} | total eventos=${eventos.length}`);
  // Solo por teléfono: el DNI se carga a mano y no identifica a quien escribe
  const encontrados = eventos.filter((ev) => {
    const desc = ev.description || "";
    // Por teléfono, o porque es un turno de una persona del grupo familiar de este titular (pedido desde otro teléfono)
    const matchTel = (telefono && desc.includes(`Teléfono: ${telefono}`) || extra.has(ev.id)) && ev.transparency !== "transparent";
    if (matchTel) console.log(`[getPatientAppointments] match: ${ev.summary} | ${ev.start?.dateTime}`);
    return matchTel;
  });
  console.log(`[getPatientAppointments] encontrados=${encontrados.length}`);
  const campoDesc = (desc, c) => ((new RegExp(`${c}: (.+)`).exec(desc || "") || [])[1] || "").trim() || null;
  return encontrados.map((ev) => ({
    event_id:  ev.id,
    titulo:    ev.summary,
    paciente:  campoDesc(ev.description, "Paciente"),
    responsable: campoDesc(ev.description, "Responsable"),
    inicio:    ev.start.dateTime,
    label: new Date(ev.start.dateTime).toLocaleString("es-AR", {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "America/Argentina/Buenos_Aires",
    }),
  }));
}

// "09:30" → { h: 9, m: 30 }. Devuelve el fallback si el formato no sirve.
function parseHora(txt, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(txt || "").trim());
  if (!m) return fallback;
  const h = parseInt(m[1]), min = parseInt(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return { h, m: min };
}

// Mismo instante, escrito en hora Argentina (UTC-3 fijo): 2026-12-03T14:30:00-03:00
function isoArgentina(dt) {
  return new Date(dt.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 19) + "-03:00";
}

// Valida que un turno caiga dentro del horario de atención con las mismas reglas que
// checkAvailability: lunes a viernes y el turno completo dentro de una franja del panel.
// Devuelve null si es válido, o el motivo si no.
function validarHorarioAtencion(fecha_hora, duracion_minutos, horarios) {
  const conOffset = /Z|[+-]\d{2}:?\d{2}$/.test(fecha_hora) ? fecha_hora : String(fecha_hora).replace(" ", "T") + "-03:00";
  const inicio = new Date(conOffset);
  if (isNaN(inicio)) return "La fecha y hora del turno no es válida.";
  const local = new Date(inicio.getTime() - 3 * 60 * 60 * 1000); // campos UTC = hora AR
  const dow = local.getUTCDay();
  const hhmm = d => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  if (dow < 1 || dow > 5) return "El consultorio atiende de lunes a viernes.";
  const minIni = local.getUTCHours() * 60 + local.getUTCMinutes();
  const minFin = minIni + (parseInt(duracion_minutos) || 30);
  const mIni = parseHora(horarios?.manana_desde, { h: 9,  m: 30 });
  const mFin = parseHora(horarios?.manana_hasta, { h: 13, m: 0  });
  const tIni = parseHora(horarios?.tarde_desde,  { h: 14, m: 0  });
  const tFin = parseHora(horarios?.tarde_hasta,  { h: 17, m: 0  });
  const franjas = [[mIni, mFin], [tIni, tFin]]
    .map(([a, b]) => [a.h * 60 + a.m, b.h * 60 + b.m])
    .filter(([a, b]) => a < b);
  if (franjas.some(([a, b]) => minIni >= a && minFin <= b)) return null;
  const txt = franjas.map(([a, b]) => `${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")} a ${String(Math.floor(b / 60)).padStart(2, "0")}:${String(b % 60).padStart(2, "0")}`).join(" y ");
  return `Las ${hhmm(local)} (hora Argentina) está fuera del horario de atención (${txt}).`;
}

/**
 * Busca slots libres en el calendario del Dr. Diego.
 * Usa Date en timezone Argentina via Intl para evitar bugs de offset.
 */
async function checkAvailability({ fecha_desde, fecha_hasta, duracion_minutos, excluir_event_id, horarios, hora_preferida, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  // Si hay hora_preferida, expandir el rango automáticamente hasta 365 días
  const MAX_DIAS_BUSQUEDA = hora_preferida ? 365 : null;

  const desdeDia = new Date(fecha_desde);
  desdeDia.setUTCHours(0, 0, 0, 0);
  let hastaDia = new Date(fecha_hasta);
  hastaDia.setUTCHours(23, 59, 59, 999);

  if (hora_preferida && MAX_DIAS_BUSQUEDA) {
    const limiteMax = new Date(desdeDia.getTime() + MAX_DIAS_BUSQUEDA * 24 * 60 * 60 * 1000);
    if (hastaDia < limiteMax) hastaDia = limiteMax;
    console.log(`[checkAvailability] hora_preferida=${hora_preferida} — buscando hasta ${hastaDia.toISOString().slice(0,10)} (máx ${MAX_DIAS_BUSQUEDA} días)`);
  }

  const { data } = await calendar.events.list({
    calendarId: CALENDAR_ID,
    timeMin: desdeDia.toISOString(),
    timeMax: hastaDia.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
  });

  // Los eventos "Mostrar como: Disponible" (transparency=transparent) no ocupan el horario: ej. avisos ACA
  const eventos = (data.items || []).filter(ev => ev.id !== excluir_event_id && ev.transparency !== "transparent");

  console.log(`[checkAvailability] ${eventos.length} eventos en rango:`);
  eventos.forEach(ev => {
    const s = new Date(ev.start.dateTime || ev.start.date);
    const e = new Date(ev.end.dateTime || ev.end.date);
    console.log(`  "${ev.summary}": ${s.toISOString()} → ${e.toISOString()}`);
  });

  // Helper: dado un Date UTC, devuelve {year, month, day, dow} en Argentina
  function arParts(dt) {
    // Usar en-US para evitar problemas con builds de ICU mínimo en Linux que pueden
    // devolver nombres en inglés incluso con locale es-AR.
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Argentina/Buenos_Aires",
      year: "numeric", month: "2-digit", day: "2-digit",
      weekday: "short",
    });
    const parts = Object.fromEntries(fmt.formatToParts(dt).map(p => [p.type, p.value]));
    return {
      year:  parseInt(parts.year),
      month: parseInt(parts.month) - 1, // 0-indexed
      day:   parseInt(parts.day),
      // en-US siempre devuelve "Sun","Mon","Tue","Wed","Thu","Fri","Sat" (estándar)
      dow:   ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(parts.weekday),
    };
  }

  // Helper: construir un Date UTC a partir de fecha AR (año, mes 0-idx, dia) y hora AR (h, m)
  function arToUTC(year, month0, day, hourAR, minAR) {
    // Argentina es UTC-3 fijo
    return new Date(Date.UTC(year, month0, day, hourAR + 3, minAR, 0, 0));
  }

  const slots = [];
  const ahora = new Date();
  const ahoraAR = ahora.toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour12: false });
  console.log(`[checkAvailability] ahora AR: ${ahoraAR} | duracion: ${duracion_minutos}min | rango: ${desdeDia.toISOString()} → ${hastaDia.toISOString()}`);
  console.log(`[checkAvailability] horarios: mañana ${horarios?.manana_desde||"09:30"}-${horarios?.manana_hasta||"13:00"}, tarde ${horarios?.tarde_desde||"14:00"}-${horarios?.tarde_hasta||"17:00"}`);

  // Iterar cada día del rango
  let cursor = new Date(desdeDia);
  cursor.setUTCHours(12, 0, 0, 0); // mediodía UTC para que en AR sea siempre el mismo día

  const hastaRef = new Date(hastaDia);
  hastaRef.setUTCHours(12, 0, 0, 0);

  while (cursor <= hastaRef) {
    const p = arParts(cursor);
    console.log(`[checkAvailability] día: ${p.year}-${String(p.month+1).padStart(2,'0')}-${String(p.day).padStart(2,'0')} dow=${p.dow}`);

    // Solo lunes (1) a viernes (5)
    if (p.dow >= 1 && p.dow <= 5) {
      // Franjas en hora AR, según la config del panel (fallback a 9:30-13:00 y 14:00-17:00)
      const mIni = parseHora(horarios?.manana_desde, { h: 9,  m: 30 });
      const mFin = parseHora(horarios?.manana_hasta, { h: 13, m: 0  });
      const tIni = parseHora(horarios?.tarde_desde,  { h: 14, m: 0  });
      const tFin = parseHora(horarios?.tarde_hasta,  { h: 17, m: 0  });

      const franjas = [
        { hIni: mIni.h, mIni: mIni.m, hFin: mFin.h, mFin: mFin.m },
        { hIni: tIni.h, mIni: tIni.m, hFin: tFin.h, mFin: tFin.m },
      ].filter(f => (f.hIni * 60 + f.mIni) < (f.hFin * 60 + f.mFin));

      console.log(`[checkAvailability] franjas activas (${franjas.length}): ${franjas.map(f => `${f.hIni}:${String(f.mIni).padStart(2,"0")}-${f.hFin}:${String(f.mFin).padStart(2,"0")} AR`).join(", ")}`);

      for (const franja of franjas) {
        let slotStart = arToUTC(p.year, p.month, p.day, franja.hIni, franja.mIni);
        const franjaFin = arToUTC(p.year, p.month, p.day, franja.hFin, franja.mFin);
        console.log(`[checkAvailability]   franja ${franja.hIni}:${String(franja.mIni).padStart(2,"0")} AR → UTC ${slotStart.toISOString()} | fin UTC ${franjaFin.toISOString()} | ahora UTC ${ahora.toISOString()}`);

        while (slotStart < franjaFin) {
          const slotEnd = new Date(slotStart.getTime() + duracion_minutos * 60 * 1000);

          if (slotEnd > franjaFin) break;
          if (slotStart <= ahora) {
            // slot ya pasó (hora AR pasada), se omite
            slotStart = new Date(slotStart.getTime() + 30 * 60 * 1000);
            continue;
          }

          const hayConflicto = eventos.some(ev => {
            const evS = new Date(ev.start.dateTime || ev.start.date);
            const evE = new Date(ev.end.dateTime   || ev.end.date);
            const overlap = slotStart < evE && slotEnd > evS;
            if (overlap) console.log(`  [bloqueado] ${slotStart.toISOString()} por "${ev.summary}" (${evS.toISOString()}→${evE.toISOString()})`);
            return overlap;
          });

          if (!hayConflicto) {
            slots.push({
              // En hora Argentina: si el modelo lee este campo, la hora mostrada es la correcta
              inicio: isoArgentina(slotStart),
              label: slotStart.toLocaleString("es-AR", {
                weekday: "long", day: "numeric", month: "long",
                hour: "2-digit", minute: "2-digit", hour12: false, // 24 hs: "16:00", como escriben los pacientes
                timeZone: "America/Argentina/Buenos_Aires",
              }),
            });
          }

          slotStart = new Date(slotStart.getTime() + 30 * 60 * 1000);
        }
      }
    }

    // Avanzar al día siguiente (sumar 24hs exactas)
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }

  console.log(`[checkAvailability] slots libres totales: ${slots.length}`);

  if (hora_preferida) {
    const [hPref, mPref] = hora_preferida.split(":").map(Number);
    const minPref = hPref * 60 + (mPref || 0);

    const getMinAR = s => {
      const ar = new Date(s.inicio).toLocaleString("en-US", {
        timeZone: "America/Argentina/Buenos_Aires",
        hour: "2-digit", minute: "2-digit", hour12: false,
      });
      const [h, m] = ar.split(":").map(Number);
      return h * 60 + m;
    };

    const enHorario    = slots.filter(s => getMinAR(s) === minPref).slice(0, 3);
    const alternativos = slots.filter(s => getMinAR(s) !== minPref).slice(0, 4);

    console.log(`[checkAvailability] en horario ${hora_preferida}: ${enHorario.length} exactos | ${alternativos.length} alternativos`);

    // Devolver estructura separada para que el agente distinga exactos de alternativos
    return {
      hora_buscada: hora_preferida,
      slots_en_horario: enHorario,       // vacío = no hay disponibilidad en ese horario
      slots_alternativos: alternativos,  // siempre ofrecer como segunda opción
    };
  }

  return slots.slice(0, 12);
}

/**
 * Crea un evento con todos los datos del paciente en la descripción.
 * Esto permite reconstruir el perfil después de un reinicio.
 */
async function createAppointment({ paciente_nombre, paciente_telefono, paciente_dni, paciente_obra_social, fecha_hora, tipo_practica, duracion_minutos, creds, excluir_event_id, responsable }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  // Si fecha_hora no tiene offset explícito, asumir hora Argentina (-03:00)
  // para evitar que el servidor UTC lo interprete como UTC y cree el turno 3hs tarde
  const fechaHoraNormalizada = /Z|[+-]\d{2}:?\d{2}$/.test(fecha_hora)
    ? fecha_hora
    : fecha_hora.replace(" ", "T") + "-03:00";
  const start = new Date(fechaHoraNormalizada);
  const end = new Date(start.getTime() + duracion_minutos * 60000);

  // ── Verificación de conflicto justo antes de crear ──────────────
  // Consulta el calendario en tiempo real para evitar doble turno
  const { data: busyData } = await calendar.events.list({
    calendarId: CALENDAR_ID,
    timeMin: start.toISOString(),
    timeMax: end.toISOString(),
    singleEvents: true,
  });

  // El turno que se está reprogramando no cuenta como conflicto
  const conflicto = (busyData.items || []).find((ev) => {
    if (excluir_event_id && ev.id === excluir_event_id) return false;
    if (ev.transparency === "transparent") return false;
    const evStart = new Date(ev.start.dateTime || ev.start.date);
    const evEnd   = new Date(ev.end.dateTime   || ev.end.date);
    return start < evEnd && end > evStart;
  });

  if (conflicto) {
    const esPropio = paciente_telefono && (conflicto.description || "").includes(`Teléfono: ${paciente_telefono}`);
    return {
      ok: false,
      conflicto_propio: !!esPropio,
      error: esPropio
        ? "Ese horario choca con un turno que este mismo paciente ya tiene a esa hora."
        : "Ese horario ya está ocupado en la agenda.",
    };
  }
  // ────────────────────────────────────────────────────────────────

  // Descripción estructurada — los campos se usan para reconstruir el perfil
  // Responsable: el titular del teléfono cuando el turno es de una persona de su grupo familiar
  const description = [
    `Paciente: ${paciente_nombre || ""}`,
    `Teléfono: ${paciente_telefono || ""}`,
    ...(responsable ? [`Responsable: ${responsable}`] : []),
    `DNI: ${paciente_dni || ""}`,
    `Obra social: ${paciente_obra_social || ""}`,
    `Práctica: ${tipo_practica}`,
  ].join("\n");

  const event = {
    summary: `${tipo_practica} — ${paciente_nombre}`,
    description,
    start: { dateTime: start.toISOString(), timeZone: "America/Argentina/Buenos_Aires" },
    end: { dateTime: end.toISOString(), timeZone: "America/Argentina/Buenos_Aires" },
  };

  let data;
  try {
    ({ data } = await calendar.events.insert({ calendarId: CALENDAR_ID, resource: event }));
  } catch (err) {
    const msg = err.message || "";
    console.error(`[calendar] error al crear turno — calendar: ${CALENDAR_ID} | ${msg}`);
    if (msg.toLowerCase().includes("writer access") || err.code === 403) {
      return { ok: false, error: `La cuenta de servicio solo tiene permiso de lectura sobre el calendario "${CALENDAR_ID}". Cambiá el permiso a "Realizar cambios en eventos" (Editor) en Google Calendar → Configuración y uso compartido.` };
    }
    return { ok: false, error: msg.slice(0, 200) || "Error al crear el evento en Google Calendar" };
  }
  console.log(`[calendar] turno creado — calendar: ${CALENDAR_ID} | paciente: ${paciente_nombre} (${paciente_telefono}) | práctica: ${tipo_practica} | inicio: ${start.toISOString()} | event_id: ${data.id}`);

  return {
    ok: true,
    event_id: data.id,
    resumen: `Turno confirmado con el Dr. Diego el ${start.toLocaleString("es-AR", {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "America/Argentina/Buenos_Aires",
    })}`,
  };
}

/**
 * Lista todos los eventos de un día específico.
 * Parsea la descripción para devolver datos del paciente.
 */
async function getAppointmentsByDay(fecha, creds) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  const inicio = new Date(`${fecha}T00:00:00-03:00`);
  const fin    = new Date(`${fecha}T23:59:59-03:00`);

  const { data } = await calendar.events.list({
    calendarId: CALENDAR_ID,
    timeMin: inicio.toISOString(),
    timeMax: fin.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
  });

  const extraer = (desc, campo) => {
    const m = desc.match(new RegExp(`${campo}: (.+)`));
    return m ? m[1].trim() : null;
  };

  return (data.items || [])
    .filter(ev => ev.status !== "cancelled")
    .map(ev => {
      const desc = ev.description || "";
      const start = new Date(ev.start.dateTime || ev.start.date);
      const end   = ev.end?.dateTime ? new Date(ev.end.dateTime) : null;
      const duracion_min = end ? Math.round((end - start) / 60000) : null;
      return {
        id:           ev.id,
        summary:      ev.summary || "",
        hora:         start.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" }),
        inicio:       ev.start.dateTime || ev.start.date,
        nombre:       extraer(desc, "Paciente") || ev.summary,
        telefono:     extraer(desc, "Teléfono"),
        responsable:  extraer(desc, "Responsable"),
        dni:          extraer(desc, "DNI"),
        practica:     extraer(desc, "Práctica") || ev.summary,
        duracion_min,
        // "Mostrar como" en Google Calendar: Disponible (no ocupa el horario) u Ocupado
        disponible:   ev.transparency === "transparent",
        todo_el_dia:  !ev.start.dateTime,
        aca:          (ev.summary || "").startsWith("ACA") || /^Estado: ACA/m.test(desc),
        asa:          /^ASA\b/.test(ev.summary || "") || /^Estado: ASA/m.test(desc),
      };
    });
}

// Inicio y duración de un evento (para saber qué hueco deja al borrarlo). null si no existe.
async function getEvento({ event_id, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  const { data: ev } = await calendar.events.get({ calendarId: CALENDAR_ID, eventId: event_id });
  if (!ev?.start?.dateTime) return null;
  const desc = ev.description || "";
  return {
    inicio: ev.start.dateTime,
    duracion_min: ev.end?.dateTime ? Math.round((new Date(ev.end.dateTime) - new Date(ev.start.dateTime)) / 60000) : 30,
    telefono: ((/Teléfono:\s*(.+)/.exec(desc) || [])[1] || "").trim() || null,
    ocupaba: ev.transparency !== "transparent",
  };
}

/**
 * Cancela un evento por ID.
 */
async function cancelAppointment({ event_id, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });
  await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: event_id });
  return { ok: true };
}

/**
 * Devuelve los eventos en un rango horario específico de un día.
 * Filtra solo los que tienen "Teléfono:" en la descripción (creados por el agente).
 */
async function getRegisteredPatientsInRange(fecha, horaInicio, horaFin, creds) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  const timeMin = new Date(`${fecha}T${horaInicio}:00-03:00`);
  const timeMax = new Date(`${fecha}T${horaFin}:00-03:00`);

  const { data } = await calendar.events.list({
    calendarId: CALENDAR_ID,
    timeMin: timeMin.toISOString(),
    timeMax: timeMax.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
  });

  const extraer = (desc, campo) => {
    const m = desc.match(new RegExp(`${campo}: (.+)`));
    return m ? m[1].trim() : null;
  };

  return (data.items || [])
    .filter(ev => ev.status !== "cancelled" && (ev.description || "").includes("Teléfono:"))
    .map(ev => {
      const desc = ev.description || "";
      const start = new Date(ev.start.dateTime || ev.start.date);
      const end   = ev.end?.dateTime ? new Date(ev.end.dateTime) : null;
      return {
        event_id:  ev.id,
        nombre:    extraer(desc, "Paciente") || ev.summary,
        telefono:  extraer(desc, "Teléfono"),
        responsable: extraer(desc, "Responsable"),
        practica:  extraer(desc, "Práctica") || ev.summary,
        hora:      start.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" }),
        inicio:    ev.start.dateTime,
        duracion_min: end ? Math.round((end - start) / 60000) : null,
      };
    });
}

/**
 * Crea un evento de bloqueo en el calendario (sin datos de paciente).
 */
async function createBlockEvent({ fecha, hora_inicio, hora_fin, etiqueta, descripcion, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const auth = getAuthClient(sa);
  const calendar = google.calendar({ version: "v3", auth });

  const start = new Date(`${fecha}T${hora_inicio}:00-03:00`);
  const end   = new Date(`${fecha}T${hora_fin}:00-03:00`);

  const { data } = await calendar.events.insert({
    calendarId: CALENDAR_ID,
    requestBody: {
      summary:     etiqueta || "BLOQUEADO",
      description: descripcion || "Bloqueo manual desde el panel de administración.",
      start: { dateTime: start.toISOString(), timeZone: "America/Argentina/Buenos_Aires" },
      end:   { dateTime: end.toISOString(),   timeZone: "America/Argentina/Buenos_Aires" },
    },
  });

  console.log(`[calendar] bloqueo creado — ${etiqueta || "BLOQUEADO"} | ${fecha} ${hora_inicio}–${hora_fin} | event_id: ${data.id}`);
  return { ok: true, event_id: data.id };
}

/**
 * Devuelve los primeros N slots disponibles en un rango de fechas.
 * Usado por el chat admin (modo doctor) para proponer horarios al paciente.
 */
async function getAvailableSlotsInRange({ fecha_desde, fecha_hasta, duracion_min = 30, max_slots = 8, horarios, creds }) {
  const slots = await checkAvailability({
    fecha_desde,
    fecha_hasta,
    duracion_minutos: duracion_min,
    horarios,
    creds,
  });
  return (slots || []).slice(0, max_slots);
}

// Turno "ausente con aviso": el evento queda visible en el calendario como aviso,
// pero en "Disponible" (no ocupa el horario) y en gris. Devuelve el evento actualizado.
async function marcarACA({ event_id, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  const { data: ev } = await calendar.events.get({ calendarId: CALENDAR_ID, eventId: event_id });
  const nombre = (/Paciente:\s*(.+)/.exec(ev.description || "") || [])[1]?.trim() || ev.summary || "";
  const summary = (ev.summary || "").startsWith("ACA —") ? ev.summary : `ACA — ${nombre}`;
  // La descripción también lo dice (primera línea), sin tocar las líneas "Paciente:", "Teléfono:", etc.
  const cuando = new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const desc = ev.description || "";
  const description = /^Estado: ACA/m.test(desc) ? desc : `Estado: ACA — ausente con aviso (avisó el ${cuando})\n${desc}`;
  const { data } = await calendar.events.patch({
    calendarId: CALENDAR_ID, eventId: event_id,
    requestBody: { summary, description, transparency: "transparent", colorId: "8" },
  });
  console.log(`[calendar] turno ${event_id} marcado ACA (${summary})`);
  return data;
}

// Turno "ausente sin aviso": lo marca el equipo cuando el turno ya pasó. No cambia "Mostrar como"
// (el horario ya empezó, no hay nada que liberar). Se puede repetir sin duplicar textos.
async function marcarASA({ event_id, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  const { data: ev } = await calendar.events.get({ calendarId: CALENDAR_ID, eventId: event_id });
  const rechazar = error => Object.assign(new Error(error), { status: 400 });
  const desc = ev?.description || "";
  if (!ev || ev.status === "cancelled") throw rechazar("Ese turno ya no está en Google Calendar");
  if ((ev.summary || "").startsWith("ACA") || /^Estado: ACA/m.test(desc)) throw rechazar("Ese turno está como ACA: el paciente avisó que no venía");
  // Manda la hora de Calendar: el turno pudo moverse a mano
  if (!ev.start?.dateTime || new Date(ev.start.dateTime) > new Date()) throw rechazar("El horario del turno todavía no pasó");
  const nombre = (/Paciente:\s*(.+)/.exec(desc) || [])[1]?.trim() || ev.summary || "";
  const summary = (ev.summary || "").startsWith("ASA —") ? ev.summary : `ASA — ${nombre}`;
  const cuando = new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const description = /^Estado: ASA/m.test(desc) ? desc : `Estado: ASA — ausente sin aviso (marcado el ${cuando})\n${desc}`;
  const { data } = await calendar.events.patch({
    calendarId: CALENDAR_ID, eventId: event_id,
    requestBody: { summary, description, colorId: "11" },
  });
  console.log(`[calendar] turno ${event_id} marcado ASA (${summary})`);
  return data;
}

// Turnos futuros creados por Mía o el panel (descripción con "Paciente:" y "Teléfono:").
// Se usa para la importación inicial del registro de turnos.
async function listarTurnosDeMia({ creds, dias = 180 }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  let eventos = [], pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId: CALENDAR_ID, singleEvents: true, orderBy: "startTime", maxResults: 2500,
      timeMin: new Date().toISOString(),
      timeMax: new Date(Date.now() + dias * 86400000).toISOString(),
      ...(pageToken ? { pageToken } : {}),
    });
    eventos = eventos.concat(data.items || []);
    pageToken = data.nextPageToken;
  } while (pageToken);
  const campo = (desc, c) => ((new RegExp(`${c}:\\s*(.+)`).exec(desc) || [])[1] || "").trim();
  return eventos
    .filter(ev => ev.start?.dateTime && ev.transparency !== "transparent")
    .filter(ev => /Paciente:/.test(ev.description || "") && campo(ev.description || "", "Teléfono"))
    .map(ev => ({
      event_id:     ev.id,
      telefono:     campo(ev.description, "Teléfono"),
      nombre:       campo(ev.description, "Paciente"),
      responsable:  campo(ev.description, "Responsable") || null,
      practica:     campo(ev.description, "Práctica") || ev.summary,
      inicio:       ev.start.dateTime,
      duracion_min: Math.round((new Date(ev.end.dateTime) - new Date(ev.start.dateTime)) / 60000),
    }));
}

// Dados varios inicios (ISO), devuelve los que siguen libres en el calendario para esa duración.
// Misma regla que createAppointment: los eventos "Disponible" (transparent) no ocupan el horario.
async function horariosLibres({ inicios, duracion_minutos = 30, creds }) {
  const lista = (inicios || []).map(i => new Date(i)).filter(d => !isNaN(d));
  if (!lista.length) return [];
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  const dur = (parseInt(duracion_minutos) || 30) * 60000;
  const min = new Date(Math.min(...lista.map(d => d.getTime())));
  const max = new Date(Math.max(...lista.map(d => d.getTime())) + dur);
  let items = [], pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId: CALENDAR_ID, timeMin: min.toISOString(), timeMax: max.toISOString(), singleEvents: true, maxResults: 2500,
      ...(pageToken ? { pageToken } : {}),
    });
    items = items.concat(data.items || []);
    pageToken = data.nextPageToken;
  } while (pageToken);
  const eventos = items.filter(ev => ev.status !== "cancelled" && ev.transparency !== "transparent");
  return (inicios || []).filter(i => {
    const s = new Date(i);
    if (isNaN(s)) return false;
    const e = new Date(s.getTime() + dur);
    return !eventos.some(ev => s < new Date(ev.end.dateTime || ev.end.date) && e > new Date(ev.start.dateTime || ev.start.date));
  });
}

// Reporte: eventos marcados ACA o ASA en el calendario en un rango (incluye los marcados a mano en Google Calendar)
async function listarAcaAsa({ desde, hasta, creds }) {
  const { sa, calendarId: CALENDAR_ID } = resolverCreds(creds);
  const calendar = google.calendar({ version: "v3", auth: getAuthClient(sa) });
  const extraer = (desc, campo) => { const m = desc.match(new RegExp(`${campo}: (.+)`)); return m ? m[1].trim() : null; };
  let items = [], pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId: CALENDAR_ID, timeMin: new Date(desde).toISOString(), timeMax: new Date(hasta).toISOString(),
      singleEvents: true, maxResults: 2500, ...(pageToken ? { pageToken } : {}),
    });
    items = items.concat(data.items || []);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items
    .filter(ev => ev.status !== "cancelled")
    .map(ev => {
      const desc = ev.description || "", summary = ev.summary || "";
      const aca = /^ACA\b/.test(summary) || /^Estado: ACA/m.test(desc);
      const asa = !aca && (/^ASA\b/.test(summary) || /^Estado: ASA/m.test(desc));
      if (!aca && !asa) return null;
      const nombre = extraer(desc, "Paciente") || summary.replace(/^(ACA|ASA)\s*[—–-]?\s*/, "").trim() || summary;
      return { event_id: ev.id, tipo: aca ? "aca" : "asa", inicio: ev.start.dateTime || ev.start.date, nombre,
               telefono: extraer(desc, "Teléfono"), practica: extraer(desc, "Práctica"), summary };
    })
    .filter(Boolean);
}

module.exports = {
  horariosLibres,
  listarAcaAsa,
  marcarACA,
  marcarASA,
  getEvento,
  listarTurnosDeMia,
  checkAvailability,
  createAppointment,
  cancelAppointment,
  findPatientByIdentifier,
  getPatientAppointments,
  getAppointmentsByDay,
  getRegisteredPatientsInRange,
  createBlockEvent,
  getAvailableSlotsInRange,
  validarHorarioAtencion,
};
