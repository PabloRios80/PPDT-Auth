require("dotenv").config();
const { createClient } = require("@supabase/supabase-js");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const path = require("path");
const axios = require("axios");

// ── PADRÓN IAPOS CON CORTE RÁPIDO ──
// Si el webservice de IAPOS está caído, cada consulta esperaba hasta 10 s (o
// más, si la conexión quedaba colgada) y eso hacía lentas todas las búsquedas.
// Ahora: tope duro de 5 s por consulta y, si falla, se deja de consultar
// durante 5 minutos (se responde al instante como "no se pudo verificar").
let padronIaposEnPausaHasta = 0;
async function padronPost(url, body, opciones = {}) {
  if (Date.now() < padronIaposEnPausaHasta) {
    throw new Error("Padrón IAPOS no disponible (reintento automático en unos minutos)");
  }
  const opts = { ...opciones, timeout: 4000 };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    opts.signal = AbortSignal.timeout(5000);
  }
  try {
    return await axios.post(url, body, opts);
  } catch (e) {
    padronIaposEnPausaHasta = Date.now() + 5 * 60 * 1000;
    throw e;
  }
}
const https = require("https");
const agenteIapos = new https.Agent({ rejectUnauthorized: false });

const app = express();
const PORT = process.env.PORT || 3004;
const JWT_SECRET = process.env.JWT_SECRET || "iapos_dp_secret_2025";
// Secreto aparte para coordinadores institucionales (ministerios): sus
// tokens NO son válidos en ninguna otra app, solo en el panel del CRM.
const JWT_SECRET_COORD = process.env.JWT_SECRET_COORD; // sin fallback a propósito

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
);

const cors = require("cors");
app.use(
  cors({
    origin: [
      "https://consultas.diapreventivoiapos.com",
      "https://cierre.diapreventivoiapos.com",
      "https://seguimiento.diapreventivoiapos.com",
      "https://prestadores.diapreventivoiapos.com",
      "https://enfermeria.diapreventivoiapos.com",
      "https://odontologia.diapreventivoiapos.com",
    ],
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// Estudios externos: los archivos llegan en base64 dentro del JSON (hasta
// ~30 MB por pedido). Va ANTES del parser general, que tiene límite chico.
app.use("/api/estudios-externos", express.json({ limit: "45mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

// ── SOLICITAR ACCESO ──
app.post("/solicitar-acceso", async (req, res) => {
  if (req.body.tipo === "prestador_institucional") {
    return solicitarAccesoPrestador(req, res);
  }

  try {
    const {
      dni,
      apellido,
      nombre,
      fecha_nacimiento,
      profesion,
      universidad,
      matricula,
      telefono,
      email,
      prestador_id,
    } = req.body;

    const sinMatricula = ["enfermera", "preventivista"];
    if (
      !dni ||
      !apellido ||
      !nombre ||
      !profesion ||
      !email ||
      (!matricula && !sinMatricula.includes(profesion))
    ) {
      return res.json({
        success: false,
        message: "Completá todos los campos obligatorios.",
      });
    }

    const dniNormalizado = dni
      .toString()
      .replace(/^[a-zA-Z]+/, "")
      .trim();
    const { data: existe } = await supabase
      .from("profesionales")
      .select("id, activo")
      .eq("dni", dniNormalizado)
      .single();

    if (existe) {
      if (existe.activo)
        return res.json({
          success: false,
          message: "Ya tenés acceso al sistema. Usá tu usuario y contraseña.",
        });
      return res.json({
        success: false,
        message: "Tu solicitud ya fue recibida y está pendiente de aprobación.",
      });
    }

    const { error } = await supabase.from("profesionales").insert({
      dni,
      apellido,
      nombre,
      fecha_nacimiento,
      profesion,
      universidad,
      matricula,
      telefono,
      email,
      prestador_id,
      activo: false,
      fecha_solicitud: new Date().toISOString(),
    });

    if (error) {
      console.error("Error Supabase:", error);
      return res.json({
        success: false,
        message: "Error al registrar la solicitud.",
      });
    }

    console.log(
      `✅ Nueva solicitud de acceso: ${nombre} ${apellido} (${profesion})`,
    );
    res.json({
      success: true,
      message:
        "Solicitud enviada correctamente. Recibirás tus credenciales por email una vez aprobada.",
    });
  } catch (error) {
    console.error("Error en /solicitar-acceso:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

async function solicitarAccesoPrestador(req, res) {
  try {
    const d = req.body;

    // Verificar si ya existe: mismo CUIT Y misma especialidad. Un mismo
    // prestador (mismo CUIT, ej. un hospital) puede brindar varios
    // servicios distintos — cada especialidad es un registro propio,
    // igual que ya pasa con ATEM (imágenes vs. coordinación DP).
    const { data: existe } = await supabase
      .from("prestadores_institucionales")
      .select("id, activo")
      .eq("cuit", d.cuit)
      .eq("especialidad", d.profesion)
      .single();

    if (existe) {
      if (existe.activo)
        return res.json({
          success: false,
          message:
            "Este prestador ya tiene acceso al sistema para esta especialidad.",
        });
      return res.json({
        success: false,
        message: "La solicitud ya fue recibida y está pendiente de aprobación.",
      });
    }

    const { error } = await supabase
      .from("prestadores_institucionales")
      .insert({
        nombre_institucion: d.nombre_institucion,
        cuit: d.cuit,
        telefono: d.telefono,
        mail: d.mail,
        direccion: d.direccion,
        localidad: d.localidad,
        provincia: d.provincia,
        nombre_responsable: d.nombre_responsable,
        dni_responsable: d.dni_responsable,
        matricula_responsable: d.matricula_responsable,
        telefono_responsable: d.telefono_responsable,
        mail_responsable: d.mail_responsable,
        especialidad: d.profesion,
        activo: false,
        fecha_solicitud: new Date().toISOString(),
      });

    if (error)
      return res.json({
        success: false,
        message: "Error al registrar la solicitud.",
      });

    console.log(`✅ Nueva solicitud prestador: ${d.nombre_institucion}`);
    res.json({
      success: true,
      message:
        "Solicitud enviada. Recibirás tus credenciales una vez aprobada.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
}
// ── LOGIN ──
app.post("/login", async (req, res) => {
  try {
    const { usuario, password } = req.body;

    let profesional = null;
    let tipoUsuario = "profesional"; // "profesional" | "prestador" | "empleado"
    let institucionPadre = null;

    const { data: prof } = await supabase
      .from("profesionales")
      .select("*")
      .eq("usuario", usuario)
      .eq("activo", true)
      .single();

    if (prof) {
      profesional = prof;
    } else {
      const { data: prest } = await supabase
        .from("prestadores_institucionales")
        .select("*")
        .eq("usuario", usuario)
        .eq("activo", true)
        .single();

      if (prest) {
        profesional = prest;
        tipoUsuario = "prestador";
      } else {
        const { data: empleado } = await supabase
          .from("prestadores_institucionales_usuarios")
          .select("*")
          .eq("usuario", usuario)
          .eq("activo", true)
          .single();

        if (empleado) {
          profesional = empleado;
          tipoUsuario = "empleado";
          const { data: institucion } = await supabase
            .from("prestadores_institucionales")
            .select("*")
            .eq("id", empleado.id_prestador)
            .single();
          institucionPadre = institucion;
        }
      }
    }

    if (!profesional) {
      // ── Coordinadores institucionales (ministerios/secretarías) ──
      const { data: coord } = await supabase
        .from("coordinadores_institucionales")
        .select("*")
        .eq("usuario", usuario)
        .eq("activo", true)
        .maybeSingle();

      if (
        coord &&
        JWT_SECRET_COORD &&
        (await bcrypt.compare(password, coord.password_hash))
      ) {
        await supabase
          .from("coordinadores_institucionales")
          .update({ ultimo_acceso: new Date().toISOString() })
          .eq("id", coord.id);

        const tokenCoord = jwt.sign(
          {
            id: coord.id,
            usuario: coord.usuario,
            tipo: "coordinador_institucional",
          },
          JWT_SECRET_COORD,
          { expiresIn: "8h" },
        );
        return res.json({
          success: true,
          token: tokenCoord,
          debe_cambiar_password: coord.debe_cambiar_password,
          profesional: {
            nombre: `${coord.nombre || ""} ${coord.apellido || ""}`.trim(),
            apellido: "",
            rol: "coordinador_institucional",
            profesion: "coordinador_institucional",
            id_sede_dp: null,
          },
        });
      }

      return res.json({
        success: false,
        message: "Usuario o contraseña incorrectos.",
      });
    }

    const passwordOk = await bcrypt.compare(
      password,
      profesional.password_hash,
    );
    if (!passwordOk) {
      return res.json({
        success: false,
        message: "Usuario o contraseña incorrectos.",
      });
    }

    const esPrestador = tipoUsuario === "prestador";
    const esEmpleado = tipoUsuario === "empleado";

    const nombreCompleto = esPrestador
      ? profesional.nombre_institucion
      : esEmpleado
        ? `${profesional.nombre || ""} ${profesional.apellido || ""}`.trim()
        : `${profesional.profesion === "bioquimico" ? "Bioq. " : ""}${profesional.nombre}`.trim();

    const profesionValor = esPrestador
      ? profesional.especialidad
      : esEmpleado
        ? institucionPadre?.especialidad || null
        : profesional.profesion;

    const idSedeValor = esPrestador ? null : profesional.id_sede_dp || null; // empleado ya trae su propio id_sede_dp

    const tokenPayload = {
      id: profesional.id,
      usuario: profesional.usuario,
      nombre: nombreCompleto,
      apellido: esPrestador ? "" : profesional.apellido || "",
      rol: profesional.rol || (esEmpleado ? "empleado_prestador" : null),
      profesion: profesionValor,
      id_sede_dp: idSedeValor,
      puede_cerrar_interno:
        esPrestador || esEmpleado
          ? false
          : profesional.puede_cerrar_interno || false,
      puede_derivar:
        esPrestador || esEmpleado ? false : profesional.puede_derivar || false,
      es_superuser:
        esPrestador || esEmpleado ? false : profesional.es_superuser || false,
      ve_tablero: profesional.ve_tablero ?? true,
      ve_agenda: profesional.ve_agenda ?? true,
      ve_crm: profesional.ve_crm ?? true,
      ve_practicas: profesional.ve_practicas ?? true,
      ve_consultas: profesional.ve_consultas ?? true,
    };

    if (esEmpleado) {
      tokenPayload.id_prestador = profesional.id_prestador;
    }

    // Funciones que puede cumplir esta persona: su profesión + las
    // adicionales (ej. un médico que en su sede también hace enfermería).
    // Si tiene más de una, el login le pregunta con cuál entra.
    const funciones = esPrestador || esEmpleado
      ? [profesionValor]
      : [...new Set([profesionValor, ...(profesional.roles_adicionales || [])].filter(Boolean))];
    tokenPayload.funciones = funciones;
    tokenPayload.profesion_principal = profesionValor;

    // Etiquetas para los botones del login cuando tiene más de una función
    // (ej. "Médico — ATEM" / "Médico derivador — OPTIMUS").
    const etiquetasFunciones = {};
    if (funciones.length > 1) {
      try {
        if (idSedeValor) {
          const { data: sede } = await supabase
            .from("sedes_dp").select("nombre").eq("id", idSedeValor).maybeSingle();
          if (sede) etiquetasFunciones[profesionValor] = sede.nombre;
        }
        if (funciones.includes("derivador") && profesional.id_institucion_derivadora) {
          const { data: inst } = await supabase
            .from("instituciones_derivadoras").select("nombre")
            .eq("id", profesional.id_institucion_derivadora).maybeSingle();
          if (inst) etiquetasFunciones.derivador = inst.nombre;
        }
      } catch (e) {
        console.warn("No se pudieron armar las etiquetas de funciones:", e.message);
      }
    }

    const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: "8h" });

    res.json({
      success: true,
      token,
      debe_cambiar_password: profesional.debe_cambiar_password,
      profesional: {
        nombre: nombreCompleto,
        apellido: esPrestador ? "" : profesional.apellido || "",
        rol: tokenPayload.rol,
        profesion: profesionValor,
        id_sede_dp: idSedeValor,
        es_superuser: tokenPayload.es_superuser,
        ve_tablero: tokenPayload.ve_tablero,
        ve_agenda: tokenPayload.ve_agenda,
        ve_crm: tokenPayload.ve_crm,
        ve_practicas: tokenPayload.ve_practicas,
        ve_consultas: tokenPayload.ve_consultas,
        funciones,
        etiquetas_funciones: etiquetasFunciones,
      },
    });
  } catch (error) {
    console.error("Error en /login:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});
// ── CAMBIAR CONTRASEÑA ──
// ── ELEGIR FUNCIÓN (para quien tiene más de una, ej. médico + enfermería) ──
// Recibe el token del login y la función elegida; devuelve un token nuevo
// con esa función como "profesion", así cada app (enfermería, portal del
// médico, etc.) lo reconoce sin cambios. Lo que cargue queda a su nombre.
app.post("/elegir-funcion", (req, res) => {
  try {
    const { token, funcion } = req.body || {};
    if (!token || !funcion)
      return res.status(400).json({ success: false, message: "Faltan datos." });
    const decoded = jwt.verify(token, JWT_SECRET);
    const funciones = decoded.funciones || [decoded.profesion];
    if (!funciones.includes(funcion))
      return res.status(403).json({ success: false, message: "No tenés habilitada esa función." });

    const { iat, exp, ...datos } = decoded;
    let cambios = { profesion: funcion, funcion_activa: funcion };

    if (funcion === "derivador") {
      // Médico que además es derivador externo (ej. Nieva: médico de ATEM
      // y derivador de Optimus). Como derivador entra EXACTAMENTE igual que
      // cualquier otro derivador: profesión médico, sin agenda interna,
      // con derivación, y en la sede del circuito de derivadores (por ahora
      // solo Espacio Prestacional Santa Fe = 1).
      cambios = {
        profesion: "medico",
        funcion_activa: "derivador",
        puede_derivar: true,
        puede_cerrar_interno: false,
        id_sede_dp: 1,
      };
    } else if (funciones.includes("derivador")) {
      // Su función de siempre (ej. médico de ATEM): igual que antes, pero sin
      // mezclar la derivación, que la hace entrando como derivador.
      cambios.puede_derivar = false;
    }

    const nuevoToken = jwt.sign({ ...datos, ...cambios }, JWT_SECRET, {
      expiresIn: "8h",
    });
    res.json({
      success: true,
      token: nuevoToken,
      profesion: cambios.profesion,
      funcion_activa: funcion,
      id_sede_dp: cambios.id_sede_dp ?? datos.id_sede_dp ?? null,
    });
  } catch (error) {
    res.status(401).json({ success: false, message: "Sesión inválida o vencida. Volvé a ingresar." });
  }
});

app.post("/cambiar-password", async (req, res) => {
  try {
    const { usuario, password_actual, password_nuevo } = req.body;

    // Buscar en profesionales primero
    let profesional = null;
    let esPrestador = false;
    let esCoordinador = false;

    const { data: prof } = await supabase
      .from("profesionales")
      .select("*")
      .eq("usuario", usuario)
      .eq("activo", true)
      .single();

    if (prof) {
      profesional = prof;
    } else {
      const { data: prest } = await supabase
        .from("prestadores_institucionales")
        .select("*")
        .eq("usuario", usuario)
        .eq("activo", true)
        .single();
      if (prest) {
        profesional = prest;
        esPrestador = true;
      } else {
        const { data: coord } = await supabase
          .from("coordinadores_institucionales")
          .select("*")
          .eq("usuario", usuario)
          .eq("activo", true)
          .maybeSingle();
        if (coord) {
          profesional = coord;
          esCoordinador = true;
        }
      }
    }

    if (!profesional)
      return res.json({ success: false, message: "Usuario no encontrado." });

    const passwordOk = await bcrypt.compare(
      password_actual,
      profesional.password_hash,
    );
    if (!passwordOk)
      return res.json({
        success: false,
        message: "Contraseña actual incorrecta.",
      });

    const nuevoHash = await bcrypt.hash(password_nuevo, 10);

    const tabla = esCoordinador
      ? "coordinadores_institucionales"
      : esPrestador
        ? "prestadores_institucionales"
        : "profesionales";
    await supabase
      .from(tabla)
      .update({ password_hash: nuevoHash, debe_cambiar_password: false })
      .eq("usuario", usuario);

    res.json({
      success: true,
      message: "Contraseña actualizada correctamente.",
    });
  } catch (error) {
    console.error("Error en /cambiar-password:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

// ── VERIFICAR TOKEN (para otras apps) ──
app.get("/verificar-token", (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.json({ valido: false });

    const decoded = jwt.verify(token, JWT_SECRET);
    res.json({ valido: true, profesional: decoded });
  } catch (error) {
    res.json({ valido: false });
  }
});
// ── APROBAR USUARIO (solo superadmin) ──
app.post("/aprobar-usuario", async (req, res) => {
  try {
    const { dni, rol, observaciones } = req.body;
    const adminKey = req.headers["x-admin-key"];

    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }
    const dniNormalizado = dni
      .toString()
      .replace(/^[a-zA-Z]+/, "")
      .trim();
    const { data: prof } = await supabase
      .from("profesionales")
      .select("nombre, apellido, email")
      .eq("dni", dniNormalizado)
      .single();

    if (!prof)
      return res.json({
        success: false,
        message: "Profesional no encontrado.",
      });

    const usuario =
      prof.apellido.toLowerCase().replace(/\s/g, "") + dni.slice(-4);
    const passwordTemporal = Math.random().toString(36).slice(-8).toUpperCase();
    const passwordHash = await bcrypt.hash(passwordTemporal, 10);
    await supabase
      .from("profesionales")
      .update({
        usuario,
        password_hash: passwordHash,
        password_temporal: passwordTemporal,
        rol: rol || "profesional",
        activo: true,
        debe_cambiar_password: true,
        fecha_alta: new Date().toISOString(),
        aprobado_por: "admin",
        observaciones,
        puede_cerrar_interno: req.body.puede_cerrar_interno === true,
        puede_derivar: req.body.puede_derivar === true,
        es_superuser: req.body.es_superuser === true,
        ve_tablero: req.body.ve_tablero !== false,
        ve_agenda: req.body.ve_agenda !== false,
        ve_crm: req.body.ve_crm !== false,
        ve_practicas: req.body.ve_practicas !== false,
        ve_consultas: req.body.ve_consultas !== false,
      })
      .eq("dni", dniNormalizado);

    console.log(`✅ Usuario aprobado: ${usuario} / ${passwordTemporal}`);
    res.json({
      success: true,
      usuario,
      passwordTemporal,
      message: `Usuario creado: ${usuario}`,
    });
  } catch (error) {
    console.error("Error en /aprobar-usuario:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

app.post("/editar-contacto-profesional", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const { dni, telefono, email, matricula } = req.body;
    if (!dni)
      return res.status(400).json({ success: false, message: "Falta DNI." });

    const { error } = await supabase
      .from("profesionales")
      .update({
        telefono: telefono || null,
        email: email || null,
        matricula: matricula || null,
      })
      .eq(
        "dni",
        dni
          .toString()
          .replace(/^[a-zA-Z]+/, "")
          .trim(),
      );

    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error("Error en /editar-contacto-profesional:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

app.post("/editar-permisos-profesional", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const { dni, puede_cerrar_interno, puede_derivar, es_superuser, roles_adicionales } = req.body;
    if (!dni)
      return res.status(400).json({ success: false, message: "Falta DNI." });

    const cambios = {
      puede_cerrar_interno: puede_cerrar_interno === true,
      puede_derivar: puede_derivar === true,
      es_superuser: es_superuser === true,
    };
    // Funciones adicionales (ej. médico que también hace enfermería).
    // Solo se toca si viene en el pedido, para no borrarlo desde otras pantallas.
    const FUNCIONES_PERMITIDAS = ["enfermera", "derivador"];
    if (Array.isArray(roles_adicionales)) {
      cambios.roles_adicionales = roles_adicionales.filter((r) => FUNCIONES_PERMITIDAS.includes(r));
    }

    const { error } = await supabase
      .from("profesionales")
      .update(cambios)
      .eq(
        "dni",
        dni
          .toString()
          .replace(/^[a-zA-Z]+/, "")
          .trim(),
      );

    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error("Error en /editar-permisos-profesional:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

app.post("/editar-contacto-prestador", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const {
      id,
      telefono,
      mail,
      direccion,
      localidad,
      provincia,
      nombre_responsable,
      telefono_responsable,
      mail_responsable,
      matricula_responsable,
    } = req.body;
    if (!id)
      return res.status(400).json({ success: false, message: "Falta id." });

    const { error } = await supabase
      .from("prestadores_institucionales")
      .update({
        telefono: telefono || null,
        mail: mail || null,
        direccion: direccion || null,
        localidad: localidad || null,
        provincia: provincia || null,
        nombre_responsable: nombre_responsable || null,
        telefono_responsable: telefono_responsable || null,
        mail_responsable: mail_responsable || null,
        matricula_responsable: matricula_responsable || null,
      })
      .eq("id", id);

    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error("Error en /editar-contacto-prestador:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

app.post("/resetear-password-prestador", async (req, res) => {
  try {
    const { id } = req.body;
    const adminKey = req.headers["x-admin-key"];

    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const { data: prest } = await supabase
      .from("prestadores_institucionales")
      .select("usuario, nombre_institucion")
      .eq("id", id)
      .single();

    if (!prest)
      return res.json({ success: false, message: "Prestador no encontrado." });

    const passwordTemporal = Math.random().toString(36).slice(-8).toUpperCase();
    const passwordHash = await bcrypt.hash(passwordTemporal, 10);

    await supabase
      .from("prestadores_institucionales")
      .update({
        password_hash: passwordHash,
        password_temporal: passwordTemporal,
        debe_cambiar_password: true,
      })
      .eq("id", id);

    console.log(`🔑 Password reseteada (prestador): ${prest.usuario}`);
    res.json({
      success: true,
      usuario: prest.usuario,
      passwordTemporal,
      message: `Contraseña reseteada para ${prest.usuario}`,
    });
  } catch (error) {
    console.error("Error en /resetear-password-prestador:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

app.post("/resetear-password", async (req, res) => {
  try {
    const { dni } = req.body;
    const adminKey = req.headers["x-admin-key"];

    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const dniNormalizado = dni
      .toString()
      .replace(/^[a-zA-Z]+/, "")
      .trim();

    const { data: prof } = await supabase
      .from("profesionales")
      .select("usuario, nombre, apellido")
      .eq("dni", dniNormalizado)
      .single();

    if (!prof)
      return res.json({ success: false, message: "Usuario no encontrado." });

    const passwordTemporal = Math.random().toString(36).slice(-8).toUpperCase();
    const passwordHash = await bcrypt.hash(passwordTemporal, 10);

    await supabase
      .from("profesionales")
      .update({
        password_hash: passwordHash,
        password_temporal: passwordTemporal,
        debe_cambiar_password: true,
      })
      .eq("dni", dniNormalizado);

    console.log(`🔑 Password reseteada: ${prof.usuario}`);
    res.json({
      success: true,
      usuario: prof.usuario,
      passwordTemporal,
      message: `Contraseña reseteada para ${prof.usuario}`,
    });
  } catch (error) {
    console.error("Error en /resetear-password:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});
// ── LISTAR SOLICITUDES PENDIENTES ──
app.get("/solicitudes-pendientes", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY) {
      return res
        .status(403)
        .json({ success: false, message: "No autorizado." });
    }

    const { data } = await supabase
      .from("profesionales")
      .select(
        "dni, nombre, apellido, profesion, email, telefono, matricula, universidad, fecha_solicitud",
      )
      .eq("activo", false)
      // Solo solicitudes nuevas (nunca aprobadas). Los desactivados tienen
      // fecha_alta y se muestran en Aprobados con el botón Reactivar.
      .is("fecha_alta", null)
      .order("fecha_solicitud", { ascending: false });

    res.json({ success: true, solicitudes: data || [] });
  } catch (error) {
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

// ── LISTAR APROBADOS ──
app.get("/usuarios-aprobados", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const { data } = await supabase
      .from("profesionales")
      .select(
        "dni, nombre, apellido, profesion, usuario, rol, fecha_alta, id_sede_dp, telefono, email, matricula, puede_cerrar_interno, puede_derivar, es_superuser, activo, roles_adicionales",
      )
      // Activos y desactivados (los desactivados tienen fecha_alta).
      .not("fecha_alta", "is", null)
      .order("activo", { ascending: false })
      .order("fecha_alta", { ascending: false });

    res.json({ success: true, profesionales: data || [] });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

// ── RECHAZAR USUARIO ──
app.post("/rechazar-usuario", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    await supabase.from("profesionales").delete().eq("dni", req.body.dni);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

app.post("/desactivar-usuario", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    await supabase
      .from("profesionales")
      .update({ activo: false })
      .eq("dni", req.body.dni);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

// ── REACTIVAR USUARIO ──
// Vuelve a habilitar a un profesional desactivado conservando usuario,
// contraseña, sede y permisos. Solo aplica a usuarios que ya fueron
// aprobados alguna vez (fecha_alta no nula): no sirve para aprobar
// solicitudes nuevas, que siguen yendo por /aprobar-usuario.
app.post("/reactivar-usuario", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const { data, error } = await supabase
      .from("profesionales")
      .update({ activo: true })
      .eq("dni", req.body.dni)
      .eq("activo", false)
      .not("fecha_alta", "is", null)
      .select("usuario");
    if (error) throw error;
    if (!data || data.length === 0)
      return res.json({
        success: false,
        message: "No se encontró un usuario desactivado con ese DNI.",
      });

    console.log(`♻️ Usuario reactivado: ${data[0].usuario}`);
    res.json({ success: true });
  } catch (error) {
    console.error("Error en /reactivar-usuario:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ── LISTAR PRESTADORES PENDIENTES ──
app.get("/prestadores-pendientes", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const { data } = await supabase
      .from("prestadores_institucionales")
      .select("*")
      .eq("activo", false)
      // Solo solicitudes nuevas; los desactivados van en Aprobados.
      .is("fecha_alta", null)
      .order("fecha_solicitud", { ascending: false });

    res.json({ success: true, prestadores: data || [] });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

// ── APROBAR PRESTADOR ──
app.post("/aprobar-prestador", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const id = parseInt(req.body.id);
    console.log("Aprobando prestador id:", id);
    const { data: prest } = await supabase
      .from("prestadores_institucionales")
      .select("nombre_institucion, cuit, especialidad")
      .eq("id", id)
      .single();

    console.log("Prestador encontrado:", prest);

    if (!prest)
      return res.json({ success: false, message: "Prestador no encontrado." });

    const usuarioBase =
      prest.nombre_institucion
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 10) + prest.cuit.slice(-4);

    // El mismo CUIT/nombre puede tener varios registros (uno por
    // especialidad, ej. un hospital que es prestador de imágenes Y de
    // espirometría) — si el usuario generado ya existe, se le suma un
    // sufijo numérico hasta encontrar uno libre.
    let usuario = usuarioBase;
    let sufijo = 1;
    while (true) {
      const { data: colision } = await supabase
        .from("prestadores_institucionales")
        .select("id")
        .eq("usuario", usuario)
        .neq("id", id)
        .maybeSingle();
      if (!colision) break;
      sufijo++;
      usuario = usuarioBase + sufijo;
    }

    const passwordTemporal = Math.random().toString(36).slice(-8).toUpperCase();
    const passwordHash = await bcrypt.hash(passwordTemporal, 10);

    const { error: errorUpdate } = await supabase
      .from("prestadores_institucionales")
      .update({
        usuario,
        password_hash: passwordHash,
        password_temporal: passwordTemporal,
        activo: true,
        debe_cambiar_password: true,
        rol: prest.especialidad,
        fecha_alta: new Date().toISOString(),
        aprobado_por: "admin",
      })
      .eq("id", id);

    if (errorUpdate) {
      console.error("Error guardando prestador aprobado:", errorUpdate.message);
      return res.status(500).json({
        success: false,
        message: "Error al guardar: " + errorUpdate.message,
      });
    }

    console.log(`✅ Prestador aprobado: ${usuario} / ${passwordTemporal}`);
    res.json({
      success: true,
      usuario,
      passwordTemporal,
      message: `Prestador creado: ${usuario}`,
    });
  } catch (error) {
    console.error("Error en /aprobar-prestador:", error.message);
    res.status(500).json({ success: false, message: "Error de conexión." });
  }
});

// ── RECHAZAR PRESTADOR ──
app.post("/rechazar-prestador", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    await supabase
      .from("prestadores_institucionales")
      .delete()
      .eq("id", req.body.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

// ── LISTAR PRESTADORES APROBADOS ──
app.get("/prestadores-aprobados", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const { data } = await supabase
      .from("prestadores_institucionales")
      .select(
        "id, nombre_institucion, especialidad, usuario, rol, fecha_alta, telefono, mail, cuit, direccion, localidad, provincia, nombre_responsable, matricula_responsable, telefono_responsable, mail_responsable, activo",
      )
      // Activos (aunque no tengan fecha_alta, hay alguno viejo así)
      // y desactivados que alguna vez fueron aprobados.
      .or("activo.eq.true,fecha_alta.not.is.null")
      .order("activo", { ascending: false })
      .order("fecha_alta", { ascending: false });

    res.json({ success: true, prestadores: data || [] });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

app.post("/desactivar-prestador", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });
    await supabase
      .from("prestadores_institucionales")
      .update({ activo: false })
      .eq("id", req.body.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
});

// ── REACTIVAR PRESTADOR ──
app.post("/reactivar-prestador", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ success: false });

    const { data, error } = await supabase
      .from("prestadores_institucionales")
      .update({ activo: true })
      .eq("id", req.body.id)
      .eq("activo", false)
      .not("fecha_alta", "is", null)
      .select("usuario");
    if (error) throw error;
    if (!data || data.length === 0)
      return res.json({
        success: false,
        message: "No se encontró un prestador desactivado con ese id.",
      });

    console.log(`♻️ Prestador reactivado: ${data[0].usuario}`);
    res.json({ success: true });
  } catch (error) {
    console.error("Error en /reactivar-prestador:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});
// ¿El valor cargado en historial_dia_preventivo indica que el estudio SE HIZO?
// En la base conviven "No se realiza" y "No se Realiza" (la mayúscula viene de
// la migración ATEM, más de 130 mil filas), "-" (planillas migradas, sin dato),
// "No aplica" y "Pendiente" (indicado pero no realizado): ninguno cuenta como
// hecho. Se compara sin mayúsculas ni tildes.
// "No se verifica" tampoco cuenta (Coordinación 03/12/2026): en osteoporosis
// los médicos lo usan sobre todo cuando NO hubo densitometría (en 2026, 3 de
// cada 4 cierres con "No se verifica" no tienen ningún estudio cargado).
const HDP_NO_HECHO = ["", "-", "no se realiza", "no aplica", "pendiente", "no se verifica"];
function resultadoHDPHecho(v) {
  if (v === null || v === undefined) return false;
  const n = String(v)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  return !HDP_NO_HECHO.includes(n);
}

// ── ENDPOINT CENTRALIZADO: /api/estudios-paciente ──
// Agrega esto en server.js de PPDT-Auth, antes del app.listen final.
// Todas las apps del sistema llaman a este único endpoint para obtener
// los estudios complementarios de un paciente, leyendo directo de Supabase.
// Requiere token JWT válido en el header Authorization.

const JWT_SECRET_ESTUDIOS = process.env.JWT_SECRET || "iapos_dp_secret_2025";

app.post("/api/estudios-paciente", async (req, res) => {
  // Verificar token
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token)
      return res
        .status(401)
        .json({ success: false, message: "Token requerido." });
    jwt.verify(token, JWT_SECRET_ESTUDIOS);
  } catch (e) {
    return res
      .status(401)
      .json({ success: false, message: "Token inválido o expirado." });
  }

  const { dni } = req.body;
  if (!dni)
    return res.status(400).json({ success: false, message: "DNI requerido." });

  // Normalizar DNI: quitar letras del principio (F3075796 → 3075796, M12345 → 12345)
  const dniNormalizado = dni
    .toString()
    .replace(/^[a-zA-Z]+/, "")
    .trim();

  // El mismo paciente puede estar guardado con o sin ceros adelante o con
  // letra F/M: se busca con todas las formas del DNI.
  const variantesDni = variantesDniHV(dni);

  try {
    const estudiosEncontrados = [];

    // ── 1. LABORATORIO ──
    const { data: laboratorios } = await supabase
      .from("practicas_historicas")
      .select("*")
      .in("dni", variantesDni)
      .eq("tipo_practica", "laboratorio")
      .order("fecha", { ascending: false });

    const labsPorFecha = {};
    (laboratorios || []).forEach((lab) => {
      let links = [];
      try {
        const parsed = JSON.parse(lab.link_pdf || "[]");
        links = Array.isArray(parsed) ? parsed : [parsed];
      } catch (e) {
        if (lab.link_pdf) links = [lab.link_pdf];
      }

      const todosLosValores = {
        Glucemia: lab.glucemia || "",
        Creatinina: lab.creatinina || "",
        "Índice Filtrado Glomerular": lab.indice_filtrado_glomerular || "",
        "Colesterol Total": lab.colesterol_total || "",
        "Colesterol HDL": lab.colesterol_hdl || "",
        "Colesterol LDL": lab.colesterol_ldl || "",
        Triglicéridos: lab.trigliceridos || "",
        HIV: lab.hiv || "",
        SOMF: lab.somf || "",
        "Hepatitis B Antígeno Superficie": lab.hepatitis_b_antigeno || "",
        "Hepatitis C": lab.hepatitis_c || "",
        "Hepatitis B Anti Core": lab.hepatitis_b_anti_core || "",
        "HPV Genotipo 16": lab.hpv_genotipo_16 || "",
        "HPV Genotipo 18": lab.hpv_genotipo_18 || "",
        "HPV Otros Genotipos Alto Riesgo": lab.hpv_otros || "",
        VDRL: lab.vdrl || "",
        PSA: lab.psa || "",
        "Chagas HAI": lab.chagas_hai || "",
        "Chagas ECLIA": lab.chagas_eclia || "",
        "Hemoglobina Glicosilada": lab.hemoglobina_glicosilada || "",
        Microalbuminuria: lab.microalbuminuria || "",
        Proteinuria: lab.proteinuria || "",
        "Clearence Creatinina": lab.clearence_creatinina || "",
      };

      const valoresConDato = Object.fromEntries(
        Object.entries(todosLosValores).filter(([_, v]) => v !== ""),
      );

      const esIndividual = lab.es_individual === true;
      let nombrePractica = null;
      if (esIndividual) {
        const campoConValor = Object.entries(todosLosValores).find(
          ([_, v]) => v !== "",
        );
        nombrePractica = campoConValor ? campoConValor[0] : "Individual";
      }

      // Un renglón de "Laboratorio" por fecha Y por PDF: si ese día se subieron
      // informes distintos (ej. uno con la química y otro con la SOMF o el HPV),
      // cada uno queda en su tarjeta con su botón PDF, así el valor que se ve
      // siempre está en el PDF que se descarga. Las filas del mismo PDF (o sin
      // PDF) se juntan en una sola, como antes.
      const fechaLab = String(lab.fecha || "").slice(0, 10);
      const pdfLab = links[0] || "";
      // Laboratorio externo (traído por el afiliado): siempre en su propia
      // tarjeta, nunca mezclado con los del DP.
      const esExterno = lab.origen === "externo";
      if (esExterno) {
        const ext = {
          TipoEstudio: "Laboratorio",
          DNI: lab.dni,
          Nombre: lab.nombre || "",
          Apellido: lab.apellido || "",
          Fecha: lab.fecha || "",
          Prestador: lab.prestador || "",
          LinkPDF: links[0] || "",
          LinksPDF: [...links],
          ResultadosLaboratorio: { ...valoresConDato },
          Resultado: lab.resultado || "",
          Externo: true,
          ValoresTranscriptos: true,
          CargadoPor: lab.cargado_por || "",
        };
        labsPorFecha["ext|" + lab.id] = ext;
        estudiosEncontrados.push(ext);
        return;
      }
      let existente = labsPorFecha[fechaLab + "|" + pdfLab];
      if (!existente && !pdfLab) {
        // Fila sin PDF: va con cualquier tarjeta de ese día.
        existente = Object.keys(labsPorFecha)
          .filter((k) => k.startsWith(fechaLab + "|"))
          .map((k) => labsPorFecha[k])[0];
      }
      if (!existente && pdfLab && labsPorFecha[fechaLab + "|"]) {
        // Había una tarjeta de ese día sin PDF: se le asigna este.
        existente = labsPorFecha[fechaLab + "|"];
        delete labsPorFecha[fechaLab + "|"];
        labsPorFecha[fechaLab + "|" + pdfLab] = existente;
      }
      if (existente) {
        Object.entries(valoresConDato).forEach(([k, v]) => {
          if (!existente.ResultadosLaboratorio[k]) existente.ResultadosLaboratorio[k] = v;
        });
        links.forEach((l) => {
          if (l && !existente.LinksPDF.includes(l)) existente.LinksPDF.push(l);
        });
        if (!existente.LinkPDF && existente.LinksPDF.length) existente.LinkPDF = existente.LinksPDF[0];
        if (!existente.Prestador && lab.prestador) existente.Prestador = lab.prestador;
        return;
      }
      const nuevo = {
        TipoEstudio: "Laboratorio",
        DNI: lab.dni,
        Nombre: lab.nombre || "",
        Apellido: lab.apellido || "",
        Fecha: lab.fecha || "",
        Prestador: lab.prestador || "",
        LinkPDF: links[0] || "",
        LinksPDF: [...links],
        ResultadosLaboratorio: { ...valoresConDato },
      };
      labsPorFecha[fechaLab + "|" + pdfLab] = nuevo;
      estudiosEncontrados.push(nuevo);
    });

    // ── 2. ODONTOLOGÍA ──
    const { data: odonto } = await supabase
      .from("odontologia_consultas")
      .select("*")
      .in("dni", variantesDni)
      .order("created_at", { ascending: false });

    (odonto || []).forEach((o) => {
      estudiosEncontrados.push({
        TipoEstudio: "Odontologia",
        DNI: o.dni,
        Nombre: o.nombre || "",
        Apellido: o.apellido || "",
        Fecha: o.fecha || "",
        Prestador: o.odontologo || "",
        LinkPDF: o.enlace_pdf || "",
        Resultado: o.riesgo_evaluacion || o.riesgo_general || "",
        Observaciones: o.observaciones || "",
      });
    });

    // ── 3. ENFERMERÍA ──
    const { data: enfermeria } = await supabase
      .from("enfermeria_consultas")
      .select("*")
      .in("dni", variantesDni)
      .order("created_at", { ascending: false });

    (enfermeria || []).forEach((e) => {
      estudiosEncontrados.push({
        TipoEstudio: "Enfermeria",
        DNI: e.dni,
        Nombre: e.nombre || "",
        Apellido: e.apellido || "",
        Fecha: e.fecha_cierre_enf || "",
        Prestador: e.nombre_enfermera || "",
        LinkPDF: e.espirometria_pdf || "",
        ResultadosEnfermeria: {
          Altura: e.altura_cm ? String(e.altura_cm) : "",
          Peso: e.peso_kg ? String(e.peso_kg) : "",
          Circunferencia_cintura: e.circunferencia_cintura_cm
            ? String(e.circunferencia_cintura_cm)
            : "",
          Presion_Arterial: e.presion_arterial || "",
          Vacunas: e.vacunas || "",
          AgudezaVisual: e.agudeza_visual || "",
          Espirometria_PDF: e.espirometria_pdf || "",
        },
      });
    });

    // ── 4. OTRAS PRÁCTICAS HISTÓRICAS ──
    const tiposOtros = [
      "mamografia",
      "eco_mamaria",
      "ecografia",
      "densitometria",
      "vcc",
      "papanicolau",
      "espirometria",
      "biopsia",
      "oftalmologia",
    ];
    const { data: otrasHistoricas } = await supabase
      .from("practicas_historicas")
      .select("*")
      .in("dni", variantesDni)
      .in("tipo_practica", tiposOtros)
      .order("fecha", { ascending: false });

    const ETIQUETAS = {
      mamografia: "Mamografia",
      eco_mamaria: "Eco mamaria",
      ecografia: "Ecografia",
      densitometria: "Densitometria",
      vcc: "VCC",
      papanicolau: "Papanicolau",
      espirometria: "Espirometria",
      biopsia: "Biopsia",
      oftalmologia: "Oftalmologia",
    };

    (otrasHistoricas || []).forEach((p) => {
      let links = [];
      try {
        const parsed = JSON.parse(p.link_pdf || "[]");
        links = Array.isArray(parsed) ? parsed : [parsed];
      } catch (e) {
        if (p.link_pdf) links = [p.link_pdf];
      }
      estudiosEncontrados.push({
        TipoEstudio: ETIQUETAS[p.tipo_practica] || p.tipo_practica,
        DNI: p.dni,
        Nombre: p.nombre || "",
        Apellido: p.apellido || "",
        Fecha: p.fecha || "",
        Prestador: p.prestador || "",
        Resultado: p.resultado || "",
        LinkPDF: links[0] || "",
        LinksPDF: links,
        ...(p.origen === "externo"
          ? { Externo: true, CargadoPor: p.cargado_por || "" }
          : {}),
      });
    });

    // ── 5. PRÁCTICAS INDIVIDUALES desde practicas_autorizadas ──
    const DESCRIPCIONES_LABORATORIO = [
      "glucemia",
      "colesterol",
      "creatinina",
      "filtrado",
      "trigliceridos",
      "anti_vih",
      "hepatitis",
      "chagas",
      "vdrl",
      "psa",
      "hpv",
      "hemoglobina",
      "microalbuminuria",
      "proteinuria",
      "clearence",
      "somf",
      "anticuerpos anti_v",
    ];

    const { data: practicasInd } = await supabase
      .from("practicas_autorizadas")
      .select("*")
      .in("dni", variantesDni)
      .eq("estado", "REALIZADA")
      .order("fecha_carga", { ascending: false });

    (practicasInd || []).forEach((p) => {
      const desc = (p.descripcion_practica || "").toLowerCase().trim();
      if (DESCRIPCIONES_LABORATORIO.some((lab) => desc.includes(lab))) return;

      // No se muestran como "estudio" acá: son registros de facturación
      // (Módulo Día Preventivo) o duplican lo que ya se ve en las tarjetas
      // dedicadas de Enfermería/Odontología/Laboratorio bioquímico.
      if (
        desc === "módulo día preventivo" ||
        desc === "práctica bioquímica" ||
        desc === "consulta de enfermería" ||
        desc === "consulta odontológica"
      )
        return;

      // La consulta médica del Día Preventivo va en su propia categoría,
      // no en "Otro".
      const tipo =
        desc === "consulta médica (día preventivo)"
          ? "Consultas médicas"
          : mapearTipoPractica(desc);

      // Laboratorio importado de SIOS (códigos 6799xx, "PPDTE - ...") y
      // registros administrativos o de facturación (módulos, acto
      // bioquímico, telereceta, consejerías, consultas extramódulo, etc.):
      // no son estudios. Solo se muestran si traen un PDF.
      const codigo = String(p.codigo_prestacion || "").trim().replace(/^0+/, "");
      if (codigo.startsWith("6799")) return;
      if (tipo === "Otro" && !p.enlace_pdf) return;

      // Mismo estudio que ya figura (estudios históricos o el relleno del
      // médico) con hasta 30 días de diferencia: no se repite. Si este trae
      // el PDF y el otro no, se le pasa el PDF.
      const fechaP = p.fecha_carga ? new Date(p.fecha_carga) : null;
      const yaEsta = estudiosEncontrados.find((e) => {
        if (e.TipoEstudio !== tipo || !fechaP || !e.Fecha) return false;
        const dif = Math.abs(new Date(e.Fecha) - fechaP) / 86400000;
        return dif <= 30;
      });
      if (yaEsta) {
        if (!yaEsta.LinkPDF && p.enlace_pdf) {
          yaEsta.LinkPDF = p.enlace_pdf;
          yaEsta.LinksPDF = [p.enlace_pdf];
        }
        if (!yaEsta.Resultado && p.resultado_texto) yaEsta.Resultado = p.resultado_texto;
        return;
      }

      estudiosEncontrados.push({
        TipoEstudio: tipo,
        DNI: p.dni,
        Nombre: p.nombre_completo?.split(" ").slice(1).join(" ") || "",
        Apellido: p.nombre_completo?.split(" ")[0] || "",
        Fecha: p.fecha_carga
          ? new Date(p.fecha_carga).toISOString().split("T")[0]
          : "",
        Prestador: p.nombre_prestador || "",
        Descripcion: p.descripcion_practica || "",
        Resultado: p.resultado_texto || "",
        LinkPDF: p.enlace_pdf || "",
        LinksPDF: p.enlace_pdf ? [p.enlace_pdf] : [],
      });
    });

    // ── 6. RELLENO DESDE HISTORIAL_DIA_PREVENTIVO (módulo del médico) ──
    // Va AL FINAL a propósito: recién acá sabemos con certeza qué prácticas
    // ya tienen un registro real (PDF, prestador, resultado) por cualquiera
    // de las otras 5 vías. Esto es solo relleno para lo que de verdad no
    // esté en ningún lado más, para no duplicar cuando se carga el PDF real.
    // Acá carga el médico el resultado de cada estudio al cerrar el Día
    // Preventivo (y también aterriza la migración ATEM). Muchas veces la
    // práctica queda "AUTORIZADA" en practicas_autorizadas para siempre
    // porque nadie la pasa a REALIZADA, pero el resultado real está acá.
    // "No se realiza" y "No aplica" cuentan como NO hecha.
    const { data: hdpRows } = await supabase
      .from("historial_dia_preventivo")
      .select(
        "somf, cancer_colon_colonoscopia, cancer_mama_mamografia, cancer_mama_eco_mamaria, " +
          "osteoporosis, obs_osteoporosis, cancer_cervico_pap, cancer_cervico_hpv, hepatitis_b, " +
          "hepatitis_c, vih, vdrl, chagas, prostata_psa, fechax, profesional",
      )
      .in("dni", variantesDni)
      .order("fechax", { ascending: false })
      .limit(1);

    const hdp = (hdpRows || [])[0] || null;
    const hdpHecha = resultadoHDPHecho;
    const tipoYaExiste = (tipo) =>
      estudiosEncontrados.some((e) => e.TipoEstudio === tipo);
    // Para "Laboratorio" no alcanza con mirar si la categoría existe (agrupa
    // muchos analitos): hay que ver si ESE analito puntual ya tiene valor.
    const clavesLabCubiertas = new Set();
    estudiosEncontrados.forEach((e) => {
      if (e.ResultadosLaboratorio)
        Object.keys(e.ResultadosLaboratorio).forEach((k) =>
          clavesLabCubiertas.add(k),
        );
    });
    const labYaCubre = (...claves) => claves.some((c) => clavesLabCubiertas.has(c));

    if (hdp) {
      // Solo estudios de imagen con categoría propia. Los analitos de
      // laboratorio (SOMF, HPV, hepatitis, VIH, VDRL, Chagas, PSA) quedan
      // afuera a propósito: el médico del cierre no es quien hizo el
      // análisis, y esa info ya está representada en "Consultas médicas".
      const CANDIDATOS_HDP = [
        {
          tipo: "Mamografia",
          resultado: hdp.cancer_mama_mamografia,
          cubierto: tipoYaExiste("Mamografia"),
        },
        {
          tipo: "Eco mamaria",
          resultado: hdp.cancer_mama_eco_mamaria,
          cubierto: tipoYaExiste("Eco mamaria"),
        },
        {
          tipo: "Densitometria",
          resultado: hdp.osteoporosis,
          obs: hdp.obs_osteoporosis,
          cubierto: tipoYaExiste("Densitometria"),
        },
        {
          tipo: "VCC",
          resultado: hdp.cancer_colon_colonoscopia,
          cubierto: tipoYaExiste("VCC"),
        },
        {
          tipo: "Papanicolau",
          resultado: hdp.cancer_cervico_pap,
          cubierto: tipoYaExiste("Papanicolau"),
        },
      ];

      CANDIDATOS_HDP.forEach((c) => {
        if (!hdpHecha(c.resultado) || c.cubierto) return;
        estudiosEncontrados.push({
          TipoEstudio: c.tipo,
          DNI: dni,
          Fecha: hdp.fechax || "",
          // Es lo que anotó el médico al cerrar: no hay informe cargado.
          Prestador: `Informado por el médico en el cierre del DP${hdp.profesional ? " (" + hdp.profesional + ")" : ""} — sin informe cargado`,
          Resultado: c.resultado,
          Observaciones: c.obs || "",
        });
      });
    }

    res.json({ success: true, estudios: estudiosEncontrados });
  } catch (e) {
    console.error("Error en /api/estudios-paciente:", e.message);
    res
      .status(500)
      .json({ success: false, message: "Error al obtener estudios." });
  }
});

function mapearTipoPractica(desc) {
  if (desc.includes("mamog")) return "Mamografia";
  if (desc.includes("eco") && desc.includes("mam")) return "Eco mamaria";
  if (desc.includes("ecograf")) return "Ecografia";
  if (desc.includes("densito")) return "Densitometria";
  if (desc.includes("colon") || desc.includes("vcc")) return "VCC";
  if (desc.includes("pap")) return "Papanicolau";
  if (desc.includes("espiro")) return "Espirometria";
  if (desc.includes("biopsia")) return "Biopsia";
  if (
    desc.includes("oftalm") ||
    desc.includes("visual") ||
    desc.includes("vision")
  )
    return "Oftalmologia";
  return "Otro";
}

app.get("/sedes-dp", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ error: "No autorizado" });
  try {
    const { data, error } = await supabase
      .from("sedes_dp")
      .select("*")
      .eq("activo", true)
      .order("ciudad");
    if (error) throw error;
    res.json({ sedes: data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/asignar-sede", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ error: "No autorizado" });
  const { dni, id_sede_dp } = req.body;
  try {
    const { error } = await supabase
      .from("profesionales")
      .update({ id_sede_dp })
      .eq("dni", dni);
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});
app.post("/asignar-superuser", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ error: "No autorizado" });
  const { dni, es_superuser } = req.body;
  try {
    const { error } = await supabase
      .from("profesionales")
      .update({ es_superuser: !!es_superuser })
      .eq("dni", dni);
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});
// Verificar afiliado IAPOS
app.get("/verificar-afiliado/:dni", async (req, res) => {
  const dni = req.params.dni;
  const hoy = new Date().toISOString().split("T")[0];
  // El padrón puede tener el DNI con o sin ceros adelante o con letra F/M
  // (ej. 08433706): se prueban las formas y vale la primera que dé activo.
  const consultar = async (dniConsulta) => {
    const soapBody = `<?xml version="1.0" encoding="utf-8"?>
    <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
        <soap:Body>
            <BEWsValidaAfi.Execute xmlns="IAPOS_WS">
                <Usuario>CONSULTAPDP</Usuario>
                <Passwd>1Qaz</Passwd>
                <Nafiliado>${dniConsulta}</Nafiliado>
                <Badocnumdo>${dniConsulta}</Badocnumdo>
                <Tidocodigo_de_documento>96</Tidocodigo_de_documento>
                <Ogorcodigo>1</Ogorcodigo>
                <Fechpresta>${hoy}</Fechpresta>
            </BEWsValidaAfi.Execute>
        </soap:Body>
    </soap:Envelope>`;
    const response = await padronPost(
      "https://aswe.santafe.gov.ar/iapos-sw-srvt/servlet/abewsvalidaafi",
      soapBody,
      {
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          SOAPAction: "IAPOS_WSaction/ABEWSVALIDAAFI.Execute",
        },
        timeout: 10000,
        httpsAgent: agenteIapos,
      },
    );
    const xml = String(response.data || "");
    const get = (tag) => {
      const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)<\/${tag}>`));
      return m ? m[1].trim() : null;
    };
    return {
      esActivo: get("Estado") === "A",
      estado: get("Estado"),
      nombre: get("Apenom"),
      edad: get("Edad"),
      sexo: get("Sexo"),
      localidad: get("Localidad"),
      mensaje: get("Msgdsc"),
    };
  };
  // Formas a probar: la escrita, sin ceros, con 8 dígitos y con F/M.
  const num = String(dni).replace(/\D/g, "").replace(/^0+/, "");
  const formas = [...new Set([String(dni).trim(), num, num && num.padStart(8, "0"), num && "F" + num, num && "M" + num].filter(Boolean))];
  let primera = null;
  try {
    for (const forma of formas) {
      const r = await consultar(forma);
      if (r.esActivo) return res.json({ ...r, dniPadron: forma });
      if (!primera) primera = r;
    }
    return res.json(primera);
  } catch (e) {
    console.error("Error consultando webservice IAPOS:", e.message);
    // "No se pudo verificar" NO es lo mismo que "confirmado inactivo".
    if (primera) return res.json(primera);
    res.status(200).json({
      esActivo: false,
      verificacionFallida: true,
      error: e.message,
    });
  }
});
// Reemplazo COMPLETO de app.get("/api/practicas-pendientes/:dni", ...)
// y de las funciones helper que lo acompañan.
// URGENTE: reemplaza el bloque anterior (el que agregaba .gt("fecha_carga", ...))
// porque ese filtro nunca funcionó -- fecha_carga es NULL en el 100% de las
// filas AUTORIZADA de toda la base, así que estaba devolviendo listas vacías.

// Tipos de practicas_historicas que resuelven una autorizada por nombre.
function practicaResueltaPorHistorica(descLower, tiposHistoricosSet) {
  if (descLower.includes("mamog")) return tiposHistoricosSet.has("mamografia");
  if (descLower.includes("eco") && descLower.includes("mam"))
    return tiposHistoricosSet.has("eco_mamaria");
  if (descLower.includes("ecograf")) return tiposHistoricosSet.has("ecografia");
  if (descLower.includes("densito")) return tiposHistoricosSet.has("densitometria");
  if (descLower.includes("colon") || descLower.includes("vcc"))
    return tiposHistoricosSet.has("vcc");
  if (descLower.includes("papanicolau")) return tiposHistoricosSet.has("papanicolau");
  if (descLower.includes("espiro")) return tiposHistoricosSet.has("espirometria");
  if (descLower.includes("biopsia")) return tiposHistoricosSet.has("biopsia");
  if (
    descLower.includes("oftalm") ||
    descLower.includes("visual") ||
    descLower.includes("vision")
  )
    return tiposHistoricosSet.has("oftalmologia");
  return false;
}

// Descripciones de laboratorio -> columna(s) en practicas_historicas.
const CAMPOS_LABORATORIO = [
  { test: (d) => d.includes("somf") || d.includes("sangre oculta"), campos: ["somf"] },
  { test: (d) => d.includes("microalbuminuria"), campos: ["microalbuminuria"] },
  { test: (d) => d.includes("proteinuria"), campos: ["proteinuria"] },
  { test: (d) => d.includes("hemoglobina glicosilada"), campos: ["hemoglobina_glicosilada"] },
  { test: (d) => d.includes("clearence"), campos: ["clearence_creatinina"] },
  {
    test: (d) =>
      d.includes("creatinina") &&
      !d.includes("clearence") &&
      !d.includes("rac") &&
      !d.includes("albumina") &&
      !d.includes("albúmina"),
    campos: ["creatinina"],
  },
  { test: (d) => d.includes("glucemia"), campos: ["glucemia"] },
  { test: (d) => d.includes("trigliceridos") || d.includes("triglicéridos"), campos: ["trigliceridos"] },
  { test: (d) => d.includes("hiv"), campos: ["hiv"] },
  { test: (d) => d.includes("vdrl"), campos: ["vdrl"] },
  { test: (d) => d.includes("psa"), campos: ["psa"] },
  { test: (d) => d.includes("filtrado"), campos: ["indice_filtrado_glomerular"] },
  { test: (d) => d.includes("chagas"), campos: ["chagas_hai", "chagas_eclia"] },
  { test: (d) => d.includes("hepatitis") && d.includes("antigeno"), campos: ["hepatitis_b_antigeno"] },
  { test: (d) => d.includes("hepatitis b") && d.includes("core"), campos: ["hepatitis_b_anti_core"] },
  { test: (d) => d.includes("hepatitis c"), campos: ["hepatitis_c"] },
  { test: (d) => d.includes("hpv"), campos: ["hpv_genotipo_16", "hpv_genotipo_18", "hpv_otros"] },
  { test: (d) => d.includes("colesterol") && d.includes("total"), campos: ["colesterol_total"] },
  { test: (d) => d.includes("colesterol") && d.includes("hdl"), campos: ["colesterol_hdl"] },
  { test: (d) => d.includes("colesterol") && d.includes("ldl"), campos: ["colesterol_ldl"] },
];

function practicaResueltaPorLaboratorio(descLower, filasLab) {
  const regla = CAMPOS_LABORATORIO.find((r) => r.test(descLower));
  if (!regla) return false;
  return filasLab.some((fila) =>
    regla.campos.some((campo) => fila[campo] !== null && fila[campo] !== undefined && fila[campo] !== ""),
  );
}

// Cruce contra historial_dia_preventivo (carga del médico en el módulo del
// Día Preventivo + migración ATEM). Un valor distinto de null y de
// "No se realiza" significa que la práctica se hizo, sea cual sea el
// resultado.
// OJO: el campo "erc" (enfermedad renal crónica) queda AFUERA a propósito:
// mezcla microalbuminuria/RAC/filtrado glomerular en un solo valor y hay
// casos con datos cargados de forma inconsistente (valor numérico en la
// observación pero categoría en "No se realiza"). Esas 3 prácticas se
// siguen resolviendo únicamente contra practicas_historicas/estado.
function practicaResueltaPorHDP(descLower, hdp) {
  if (!hdp) return false;
  const hecha = resultadoHDPHecho;

  if (descLower.includes("somf") || descLower.includes("sangre oculta")) return hecha(hdp.somf);
  if (descLower.includes("colon") || descLower.includes("vcc"))
    return hecha(hdp.cancer_colon_colonoscopia);
  if (descLower.includes("mamog")) return hecha(hdp.cancer_mama_mamografia);
  if (descLower.includes("eco") && descLower.includes("mam")) return hecha(hdp.cancer_mama_eco_mamaria);
  if (descLower.includes("densito")) return hecha(hdp.osteoporosis);
  if (descLower.includes("papanicolau")) return hecha(hdp.cancer_cervico_pap);
  if (descLower.includes("hpv")) return hecha(hdp.cancer_cervico_hpv);
  if (descLower.includes("hepatitis") && descLower.includes("b")) return hecha(hdp.hepatitis_b);
  if (descLower.includes("hepatitis") && descLower.includes("c")) return hecha(hdp.hepatitis_c);
  if (descLower.includes("vih") || descLower.includes("hiv")) return hecha(hdp.vih);
  if (descLower.includes("vdrl")) return hecha(hdp.vdrl);
  if (descLower.includes("chagas")) return hecha(hdp.chagas);
  if (descLower.includes("psa")) return hecha(hdp.prostata_psa);
  return false;
}

// Prácticas pendientes por DNI
app.get("/api/practicas-pendientes/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);

    const dni = req.params.dni;

    const [
      { data: practicas },
      { data: enfermeria },
      { data: odontologia },
      { data: historicas },
      { data: hdpRows },
    ] = await Promise.all([
      supabase
        .from("practicas_autorizadas")
        .select("descripcion_practica, codigo_prestacion")
        .in("dni", variantesDniHV(dni))
        .eq("estado", "AUTORIZADA"),
      supabase.from("enfermeria_consultas").select("id").in("dni", variantesDniHV(dni)).limit(1),
      supabase.from("odontologia_consultas").select("id").in("dni", variantesDniHV(dni)).limit(1),
      supabase
        .from("practicas_historicas")
        .select(
          "tipo_practica, origen, somf, microalbuminuria, proteinuria, hemoglobina_glicosilada, " +
            "clearence_creatinina, creatinina, glucemia, trigliceridos, hiv, vdrl, psa, " +
            "indice_filtrado_glomerular, chagas_hai, chagas_eclia, hepatitis_b_antigeno, " +
            "hepatitis_b_anti_core, hepatitis_c, hpv_genotipo_16, hpv_genotipo_18, hpv_otros, " +
            "colesterol_total, colesterol_hdl, colesterol_ldl",
        )
        .in("dni", variantesDniHV(dni)),
      supabase
        .from("historial_dia_preventivo")
        .select(
          "somf, cancer_colon_colonoscopia, cancer_mama_mamografia, cancer_mama_eco_mamaria, " +
            "osteoporosis, cancer_cervico_pap, cancer_cervico_hpv, hepatitis_b, hepatitis_c, " +
            "vih, vdrl, chagas, prostata_psa, fechax",
        )
        .in("dni", variantesDniHV(dni))
        .order("fechax", { ascending: false })
        .limit(1),
    ]);

    const tieneEnfermeria = (enfermeria || []).length > 0;
    const tieneOdontologia = (odontologia || []).length > 0;

    // Los estudios externos (traídos por el afiliado) no cuentan acá: si están
    // vigentes, la base ya pasó la práctica a EXCEPCIONADA al cargarlos; si son
    // viejos, la práctica sigue pendiente de verdad.
    const historicasDP = (historicas || []).filter((h) => h.origen !== "externo");
    const tiposHistoricosSet = new Set(
      historicasDP
        .map((h) => h.tipo_practica)
        .filter((t) => t && t !== "laboratorio"),
    );
    const filasLab = historicasDP.filter((h) => h.tipo_practica === "laboratorio");
    const hdp = (hdpRows || [])[0] || null;

    const CUBIERTAS_POR_ENFERMERIA = [
      "tomar ta",
      "calcular imc",
      "vacuna",
      "control vision",
      "control visión",
    ];
    const CUBIERTAS_POR_ODONTOLOGIA = ["odontolog", "odontológ"];

    // Prácticas que NO se muestran como pendientes en la consulta del afiliado:
    // - las del Programa de Seguimiento de Crónicos (HbA1c, microalbuminuria,
    //   RAC, clearence: códigos 679919-679922 y "PPDTE - ..."), que solo
    //   cuentan para los pacientes que ingresan a ese seguimiento;
    // - las consejerías, que se dan siempre por cumplidas en el cierre del DP.
    const CODIGOS_SEGUIMIENTO_CRONICOS = ["679919", "679920", "679921", "679922"];
    const esDeSeguimientoCronicos = (desc, codigo) =>
      CODIGOS_SEGUIMIENTO_CRONICOS.includes(String(codigo || "").trim()) ||
      desc.startsWith("ppdte") ||
      desc.startsWith("rac ") || desc.startsWith("rac-") ||
      desc.includes("microalbumin") ||
      desc.includes("hemoglobina glicosilada") ||
      desc.includes("clearence") ||
      desc.includes("proteinuria");
    const esConsejeria = (desc) => desc.includes("consejer");

    const pendientesFiltradas = (practicas || []).filter((p) => {
      const desc = (p.descripcion_practica || "").toLowerCase().trim();
      if (esConsejeria(desc)) return false;
      if (esDeSeguimientoCronicos(desc, p.codigo_prestacion)) return false;
      if (tieneEnfermeria && CUBIERTAS_POR_ENFERMERIA.some((k) => desc.includes(k)))
        return false;
      if (tieneOdontologia && CUBIERTAS_POR_ODONTOLOGIA.some((k) => desc.includes(k)))
        return false;
      if (practicaResueltaPorHistorica(desc, tiposHistoricosSet)) return false;
      if (practicaResueltaPorLaboratorio(desc, filasLab)) return false;
      if (practicaResueltaPorHDP(desc, hdp)) return false;
      return true;
    });

    res.json({ success: true, practicas: pendientesFiltradas });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Turnos externos por DNI
app.get("/api/turnos-externos-afiliado/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);
    const { data } = await supabase
      .from("turnos_prestadores_externos")
      .select("practica, nombre_prestador, fecha_turno, hora_turno, estado")
      .in("dni", variantesDniHV(req.params.dni))
      .order("created_at", { ascending: false });
    res.json({ success: true, turnos: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Derivaciones por DNI
app.get("/api/derivaciones-afiliado/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);
    const { data } = await supabase
      .from("derivaciones")
      .select("especialidad, motivo, estado, fecha_seguimiento")
      .in("dni", variantesDniHV(req.params.dni))
      .order("fecha_derivacion", { ascending: false });
    res.json({ success: true, derivaciones: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── SEGUIMIENTO DE CRÓNICOS Y CONSULTAS EXTRAMÓDULO (Consulta de Afiliado) ──
// Para el PV no se muestra todo: de cada seguimiento solo los temas con
// calificación Regular/Malo y los que tienen observaciones, más la
// observación general del profesional. De las extramódulo: motivo,
// diagnóstico, indicaciones y recordatorio.
const TEMAS_SEGUIMIENTO = {
  riesgo_cardiovascular: "Riesgo cardiovascular", hipertension: "Hipertensión",
  diabetes: "Diabetes", dislipemia: "Dislipemia", imc: "IMC / peso",
  tabaquismo: "Tabaquismo", consumo_alcohol: "Consumo de alcohol",
  actividad_fisica: "Actividad física", alimentacion_saludable: "Alimentación",
  actividad_descanso: "Actividad y descanso", gestion_emocional: "Gestión emocional",
  depresion: "Depresión", violencia: "Violencia", redes_apoyo: "Redes de apoyo",
  adherencia_tratamiento: "Adherencia al tratamiento", erc: "Enfermedad renal crónica",
  epoc: "EPOC", somf: "SOMF", colonoscopia: "Colonoscopía", mamografia: "Mamografía",
  papanicolau: "Papanicolau", hpv: "HPV", psa: "PSA", osteoporosis: "Osteoporosis",
  aneurisma_aorta: "Aneurisma de aorta", hepatitis_b: "Hepatitis B",
  hepatitis_c: "Hepatitis C", vih: "VIH", its: "ITS", agudeza_visual: "Agudeza visual",
  control_odontologico: "Control odontológico", prevencion_caidas: "Prevención de caídas",
  acido_folico: "Ácido fólico", seguridad_vial: "Seguridad vial", aspirina: "Aspirina",
};
const CALIF_ALERTA = ["regular", "malo"];

app.get("/api/seguimientos-afiliado/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);

    const variantes = variantesDniHV(req.params.dni);
    const [seg, ext] = await Promise.all([
      supabase.from("seguimiento_cronicos").select("*")
        .in("dni_paciente", variantes).order("fecha_seguimiento", { ascending: false }),
      supabase.from("consultas_extramodulo")
        .select("fecha, profesional, motivo_consulta, diagnostico, indicaciones, recordatorio")
        .in("dni", variantes).order("fecha", { ascending: false }),
    ]);
    if (seg.error) throw seg.error;
    if (ext.error) throw ext.error;

    const txt = (v) => (v === null || v === undefined ? "" : String(v).trim());
    const seguimientos = (seg.data || []).map((s) => {
      const temas = [];
      Object.entries(TEMAS_SEGUIMIENTO).forEach(([clave, nombre]) => {
        const calif = txt(s[clave + "_calificacion"]);
        const obs = txt(s[clave + "_observaciones"]);
        const alerta = CALIF_ALERTA.includes(calif.toLowerCase());
        if (alerta || obs) temas.push({ tema: nombre, calificacion: calif || null, alerta, observacion: obs || null });
      });
      // Primero lo que está mal, después lo regular, después solo observaciones
      const peso = (t) => (/malo/i.test(t.calificacion || "") ? 0 : t.alerta ? 1 : 2);
      temas.sort((a, b) => peso(a) - peso(b));
      return {
        fecha: s.fecha_seguimiento || s.created_at,
        profesional: s.profesional_apellido_nombre || "",
        temas,
        observacion_profesional: txt(s.observacion_profesional) || null,
      };
    });

    const extramodulo = (ext.data || []).map((c) => ({
      fecha: c.fecha,
      profesional: c.profesional || "",
      motivo: txt(c.motivo_consulta) || null,
      diagnostico: txt(c.diagnostico) || null,
      indicaciones: txt(c.indicaciones) || null,
      recordatorio: txt(c.recordatorio) || null,
    }));

    res.json({ success: true, seguimientos, extramodulo });
  } catch (e) {
    console.error("Error en /api/seguimientos-afiliado:", e.message);
    res.status(500).json({ success: false, seguimientos: [], extramodulo: [] });
  }
});

// Último DP por DNI
// Variantes con que puede estar guardado un mismo DNI en la base: con o sin
// ceros adelante y con o sin letra (F/M/L de LC/LE). Se busca por igualdad
// contra estas variantes, no por sufijo: "%5125963" también encontraba a
// otra persona con DNI 15125963.
function variantesDniHV(dni) {
  const original = String(dni || "").trim();
  const num = original.replace(/\D/g, "").replace(/^0+/, "");
  if (!num) return [original];
  const set = new Set([
    original, num, "0" + num, num.padStart(8, "0"),
    "F" + num, "M" + num, "L" + num, "F0" + num, "M0" + num,
  ]);
  return [...set].filter(Boolean);
}

app.get("/api/ultimo-dp/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);
    // Los cierres anulados no cuentan como último DP.
    const { data } = await supabase
      .from("historial_dia_preventivo")
      .select("fechax, efector, tipo")
      .in("dni", variantesDniHV(req.params.dni))
      .neq("estado_registro", "anulado")
      .order("fechax", { ascending: false })
      .limit(1)
      .maybeSingle();
    res.json({ success: true, ultimoDP: data || null });
  } catch (e) {
    res.json({ success: true, ultimoDP: null });
  }
});

// Trae TODAS las hojas de vida de un DNI (adultos: historial_hoja_de_vida y
// afiliados; menores: afiliados_menores), de la más nueva a la más vieja.
// La misma carga suele estar en historial_hoja_de_vida y en afiliados: se
// deja una sola por tipo y minuto de carga.
async function obtenerHojasDeVida(dni) {
  const variantes = variantesDniHV(dni);
  const [hist, adult, menor] = await Promise.all([
    supabase.from("historial_hoja_de_vida").select("*").in("dni", variantes),
    supabase.from("afiliados").select("*").in("dni", variantes),
    supabase.from("afiliados_menores").select("*").in("dni", variantes),
  ]);
  const hojas = [];
  (hist.data || []).forEach((d) => hojas.push({ tipo: "adulto", d }));
  (adult.data || []).forEach((d) => hojas.push({ tipo: "adulto", d }));
  (menor.data || []).forEach((d) => hojas.push({ tipo: "menor", d }));

  const vistas = new Set();
  return hojas
    .sort(
      (a, b) =>
        new Date(b.d.fecha_carga || 0) - new Date(a.d.fecha_carga || 0),
    )
    .filter((h) => {
      const clave = `${h.tipo}|${String(h.d.fecha_carga || "").slice(0, 16)}`;
      if (vistas.has(clave)) return false;
      vistas.add(clave);
      return true;
    });
}

app.get("/api/hoja-de-vida/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);

    // Se devuelve la hoja de vida MÁS NUEVA entre las tres tablas (antes se
    // miraba primero el historial y, si había algo, no se veía una carga más
    // reciente en afiliados). El frontend decide si es la del DP actual.
    // Las migradas de ATEM (origen *_HISTORICO) solo se devuelven si no hay
    // ninguna hoja de vida real completada por el afiliado.
    const hojas = await obtenerHojasDeVida(req.params.dni);
    const esHistorica = (h) =>
      String(h.d.origen_carga || "").toUpperCase().includes("HISTORICO");
    const ultima = hojas.find((h) => !esHistorica(h)) || hojas[0];

    if (!ultima) {
      return res.json({ success: true, hojaDeVida: null, esMenor: false });
    }
    if (ultima.tipo === "menor") {
      return res.json({
        success: true,
        hojaDeVida: null,
        esMenor: true,
        datosMenor: ultima.d,
      });
    }
    res.json({ success: true, hojaDeVida: ultima.d, esMenor: false });
  } catch (e) {
    res.json({ success: true, hojaDeVida: null, esMenor: false });
  }
});

// Listado de todas las hojas de vida del afiliado, por fecha (botón "Ver hojas
// de vida anteriores" en consulta-afiliado).
app.get("/api/hojas-de-vida/:dni", async (req, res) => {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false });
    jwt.verify(token, JWT_SECRET);

    const hojas = await obtenerHojasDeVida(req.params.dni);
    res.json({
      success: true,
      hojas: hojas.map((h) => {
        const { datos_origen, ...datos } = h.d; // la planilla cruda de ATEM no hace falta
        return {
          tipo: h.tipo,
          fecha_carga: h.d.fecha_carga,
          origen_carga: h.d.origen_carga || null,
          datos,
        };
      }),
    });
  } catch (e) {
    res.status(500).json({ success: false, hojas: [] });
  }
});
// Sedes de un prestador
app.get("/prestador-sedes/:id_prestador", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  try {
    const { data, error } = await supabase
      .from("prestador_sedes")
      .select("id, id_sede_dp, sedes_dp(nombre, ciudad)")
      .eq("id_prestador", req.params.id_prestador);
    if (error) throw error;
    res.json({ success: true, sedes: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Asignar una sede a un prestador
app.post("/prestador-sedes", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  const { id_prestador, id_sede_dp } = req.body;
  try {
    const { error } = await supabase
      .from("prestador_sedes")
      .insert({ id_prestador, id_sede_dp });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});
// Endpoint público de solo lectura (sin x-admin-key) para el formulario de solicitud de acceso
app.get("/sedes-dp-publico", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("sedes_dp")
      .select("id, nombre, ciudad")
      .eq("activo", true)
      .order("nombre");
    if (error) throw error;
    res.json({ success: true, sedes: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Quitar una sede de un prestador
app.delete("/prestador-sedes/:id", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  try {
    await supabase.from("prestador_sedes").delete().eq("id", req.params.id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── PRÁCTICAS QUE PUEDE CARGAR CADA PRESTADOR INSTITUCIONAL ──
app.get("/prestador-practicas/:id_prestador", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  try {
    const { data, error } = await supabase
      .from("prestador_practicas")
      .select("id, practica")
      .eq("id_prestador", req.params.id_prestador);
    if (error) throw error;
    res.json({ success: true, practicas: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.post("/prestador-practicas", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  const { id_prestador, practica } = req.body;
  try {
    const { error } = await supabase
      .from("prestador_practicas")
      .insert({ id_prestador, practica });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.delete("/prestador-practicas/:id_prestador/:practica", async (req, res) => {
  const adminKey = req.headers["x-admin-key"];
  if (adminKey !== process.env.ADMIN_KEY)
    return res.status(403).json({ success: false });
  try {
    await supabase
      .from("prestador_practicas")
      .delete()
      .eq("id_prestador", req.params.id_prestador)
      .eq("practica", req.params.practica);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── ESTUDIOS EXTERNOS (traídos por el afiliado / hechos fuera del DP) ──
// Los carga el PV desde Consulta de Afiliado. Se guardan en
// practicas_historicas con origen "externo" y prestador "Externo – traído
// por el afiliado": NO pasan por practicas_autorizadas, así que nunca se
// facturan ni van a carga en SIOS. Se ven en todas las apps como un estudio
// más. Si el estudio está vigente, un trigger de la base pasa a EXCEPCIONADA
// la práctica autorizada que cubre (tabla cobertura_estudio_externo).
const PRESTADOR_EXTERNO = "Externo – traído por el afiliado";
const TIPOS_EXTERNOS = {
  mamografia: "Mamografía",
  eco_mamaria: "Ecografía mamaria",
  ecografia: "Ecografía abdominal / aorta",
  densitometria: "Densitometría",
  vcc: "Videocolonoscopía (VCC)",
  papanicolau: "Papanicolau (PAP)",
  espirometria: "Espirometría",
  oftalmologia: "Oftalmología",
  laboratorio: "Laboratorio",
};
const CAMPOS_LAB_EXTERNO = [
  "glucemia", "creatinina", "indice_filtrado_glomerular", "colesterol_total",
  "colesterol_hdl", "colesterol_ldl", "trigliceridos", "hiv", "vdrl",
  "hepatitis_b_antigeno", "hepatitis_b_anti_core", "hepatitis_c", "chagas_hai",
  "chagas_eclia", "psa", "somf", "hpv_genotipo_16", "hpv_genotipo_18", "hpv_otros",
  "hemoglobina_glicosilada", "microalbuminuria",
];
const MIME_EXTERNOS = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};
const MAX_ARCHIVO_EXTERNO = 15 * 1024 * 1024; // 15 MB por archivo
const MAX_TOTAL_EXTERNO = 30 * 1024 * 1024; // 30 MB por carga

app.post("/api/estudios-externos", async (req, res) => {
  let usuario;
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false, message: "Sesión vencida. Volvé a ingresar." });
    usuario = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ success: false, message: "Sesión vencida. Volvé a ingresar." });
  }

  const subidos = []; // para borrar los archivos si algo falla
  const borrarSubidos = async () => {
    if (subidos.length)
      await supabase.storage.from("resultados-practicas").remove(subidos).catch(() => {});
  };

  try {
    const b = req.body || {};
    const num = String(b.dni || "").replace(/\D/g, "").replace(/^0+/, "");
    if (!num || num.length < 6)
      return res.status(400).json({ success: false, message: "DNI inválido." });

    const tipo = String(b.tipo || "");
    if (!TIPOS_EXTERNOS[tipo])
      return res.status(400).json({ success: false, message: "Elegí el tipo de estudio." });

    const fecha = String(b.fecha || "").slice(0, 10);
    const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || fecha < "2000-01-01")
      return res.status(400).json({ success: false, message: "Ingresá la fecha en que se hizo el estudio." });
    if (fecha > hoy)
      return res.status(400).json({ success: false, message: "La fecha del estudio no puede ser posterior a hoy." });

    const texto = String(b.texto_informe || "").trim().slice(0, 20000);
    const lugar = String(b.lugar || "").trim().slice(0, 150);

    const valores = {};
    if (tipo === "laboratorio" && b.valores_lab && typeof b.valores_lab === "object") {
      CAMPOS_LAB_EXTERNO.forEach((c) => {
        const v = String(b.valores_lab[c] ?? "").trim().slice(0, 100);
        if (v) valores[c] = v;
      });
    }
    if (tipo === "laboratorio" && Object.keys(valores).length === 0)
      return res.status(400).json({ success: false, message: "Cargá al menos un valor del laboratorio." });

    const archivos = Array.isArray(b.archivos) ? b.archivos.slice(0, 10) : [];
    if (!archivos.length && texto.length < 20)
      return res.status(400).json({
        success: false,
        message: "Adjuntá el informe (PDF, foto o Word) o copiá el texto del informe.",
      });

    // Archivos → storage (bucket público resultados-practicas, carpeta del DNI)
    let total = 0;
    const links = [];
    const marca = Date.now();
    for (let i = 0; i < archivos.length; i++) {
      const a = archivos[i] || {};
      const mime = String(a.tipo_mime || "").toLowerCase();
      const ext = MIME_EXTERNOS[mime];
      if (!ext) {
        await borrarSubidos();
        return res.status(400).json({
          success: false,
          message: `El archivo "${a.nombre || i + 1}" no es PDF, foto ni Word.`,
        });
      }
      const buf = Buffer.from(String(a.base64 || "").replace(/^data:[^,]*,/, ""), "base64");
      total += buf.length;
      if (!buf.length || buf.length > MAX_ARCHIVO_EXTERNO || total > MAX_TOTAL_EXTERNO) {
        await borrarSubidos();
        return res.status(400).json({
          success: false,
          message: "Los archivos son demasiado grandes (máximo 15 MB cada uno y 30 MB en total).",
        });
      }
      const ruta = `${num}/externo_${marca}_${i + 1}.${ext}`;
      const { error: errSubida } = await supabase.storage
        .from("resultados-practicas")
        .upload(ruta, buf, { contentType: mime, upsert: false });
      if (errSubida) throw new Error("No se pudo subir el archivo: " + errSubida.message);
      subidos.push(ruta);
      links.push(supabase.storage.from("resultados-practicas").getPublicUrl(ruta).data.publicUrl);
    }

    // Nombre del paciente: el que ya figura en sus estudios; si no, el del padrón.
    let nombre = "", apellido = "";
    const { data: previa } = await supabase
      .from("practicas_historicas")
      .select("nombre, apellido")
      .in("dni", variantesDniHV(num))
      .not("apellido", "is", null)
      .order("fecha", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (previa && previa.apellido) {
      nombre = previa.nombre || "";
      apellido = previa.apellido || "";
    } else if (b.nombre_completo) {
      const partes = String(b.nombre_completo).trim().split(/\s+/);
      apellido = partes.shift() || "";
      nombre = partes.join(" ");
    }

    const cargadoPor = `${usuario.nombre || ""} ${usuario.apellido || ""}`.trim() +
      (usuario.usuario ? ` (${usuario.usuario})` : "");
    const resultado = texto || null;

    const { data: fila, error } = await supabase
      .from("practicas_historicas")
      .insert({
        dni: num,
        nombre: nombre || null,
        apellido: apellido || null,
        tipo_practica: tipo,
        fecha,
        prestador: PRESTADOR_EXTERNO + (lugar ? ` (${lugar})` : ""),
        resultado,
        link_pdf: links.length ? JSON.stringify(links) : null,
        es_individual: false,
        origen: "externo",
        cargado_por: cargadoPor || "PV",
        lugar_realizacion: lugar || null,
        ...valores,
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);

    // Qué prácticas autorizadas quedaron cubiertas (las marca el trigger)
    const { data: cubiertas } = await supabase
      .from("practicas_autorizadas")
      .select("descripcion_practica")
      .in("dni", variantesDniHV(num))
      .eq("estado", "EXCEPCIONADA")
      .like("observaciones", `%registro #${fila.id}).%`);

    console.log(`📎 Estudio externo #${fila.id} (${tipo}) DNI ${num} por ${cargadoPor}`);
    res.json({
      success: true,
      id: fila.id,
      links,
      excepcionadas: (cubiertas || []).map((c) => c.descripcion_practica),
    });
  } catch (e) {
    console.error("Error en /api/estudios-externos:", e.message);
    await borrarSubidos();
    res.status(500).json({ success: false, message: "No se pudo guardar el estudio. Intentá de nuevo." });
  }
});

app.listen(PORT, () =>
  console.log(`PPDT-Auth corriendo en http://localhost:${PORT}`),
);