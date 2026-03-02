// server.js
// SOAP receptor + parse XML interno a JSON + guardar XML/JSON en logs
// + Envío a DGH REST (/api/laboratorio/RegistrarResultado/)
// ✅ Regla definitiva de médicos:
//    - Para Dinámica (DGH), el "código" válido es <NombreMedico>
//    - EXCEPCIÓN: el médico "JBAUTISTA" (Bautista) se envía con <CodigoMedico> original
//    - Todos los demás: CodigoMedico se reemplaza por NombreMedico (LPG->LPGM, BYM->BYMC, JLV->JLVP, etc.)
// + Ajuste de FechaRealizacion y FechaResultado (no futuro)
// + Idempotencia: "ya tiene resultado" se toma como OK

require("dotenv").config();

const express = require("express");
const soap = require("soap");
const fs = require("fs");
const path = require("path");
const bodyParser = require("body-parser");
const { XMLParser } = require("fast-xml-parser");
const axios = require("axios");

const app = express();

// =========================
// 0) Config DGH (REST)
// =========================
const DGH_BASE_URL = process.env.DGH_BASE_URL || "http://128.0.13.1:93";
const DGH_TIMEOUT_MS = Number(process.env.DGH_TIMEOUT_MS || 15000);
const DGH_SEND_MODE = (process.env.DGH_SEND_MODE || "fire").toLowerCase(); // sync | fire
const DGH_RESULTADO_MARGIN_MS = Number(process.env.DGH_RESULTADO_MARGIN_MS || 10000);

// =========================
// 1) Capturar request crudo (SOAP/XML)
// =========================
app.use(bodyParser.raw({ type: () => true, limit: "50mb" }));

app.use((req, res, next) => {
  console.log("HTTP:", req.method, req.url);
  next();
});

// =========================
// 2) Rutas de logs
// =========================
const RAW_DIR = path.join(__dirname, "logs", "raw");
const PARSED_DIR = path.join(__dirname, "logs", "parsed");
const SENT_DIR = path.join(__dirname, "logs", "sent");

[RAW_DIR, PARSED_DIR, SENT_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// =========================
// 3) Cargar WSDL
// =========================
const wsdl = fs.readFileSync("./service.wsdl", "utf8");

// =========================
// 4) Helper: extraer XML "venga como venga"
// =========================
function extractXml(args) {
  return (
    args?.Resultado ||
    args?.resultado ||
    args?.value ||
    args?.Value ||
    args?.xml ||
    args?.arg0 ||
    ""
  );
}

// =========================
// 5) Parser XML -> JSON (solo para logs/validación)
// =========================
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: true,
  processEntities: true,
});

function parseResultadosXmlToJson(xmlString) {
  if (!xmlString || typeof xmlString !== "string") {
    throw new Error("XML vacío o inválido");
  }

  const parsed = xmlParser.parse(xmlString);

  const root = parsed?.HCCLServicioResultados;
  if (!root) throw new Error("No se encontró nodo raíz HCCLServicioResultados");

  let resultados = root.Resultados ?? [];
  if (!Array.isArray(resultados)) resultados = [resultados];

  const examenes = resultados
    .map((r) => r?.HCCLServicioResultadoExamen)
    .filter(Boolean)
    .flatMap((x) => (Array.isArray(x) ? x : [x]));

  return { parsed, examenes };
}

// =========================
// 6) Guardar a disco (XML y JSON)
// =========================
function safeFileName(str) {
  return String(str || "")
    .replace(/[^\w.-]+/g, "_")
    .slice(0, 120);
}

function saveXmlAndJson({ xml, examenes, prefix = "RegistrarResultado" }) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const first = examenes?.[0] || {};
  const oid = safeFileName(first.OIDSolicitud || "NA");
  const cod = safeFileName(first.CodigoServicio || "NA");
  const baseName = `${prefix}_${timestamp}_OID_${oid}_COD_${cod}`;

  const xmlPath = path.join(RAW_DIR, `${baseName}.xml`);
  const jsonPath = path.join(PARSED_DIR, `${baseName}.json`);

  fs.writeFileSync(xmlPath, xml, "utf8");
  fs.writeFileSync(jsonPath, JSON.stringify(examenes, null, 2), "utf8");

  return { xmlPath, jsonPath, baseName };
}

function saveDghResponse({ baseName, responseObj }) {
  try {
    const file = path.join(SENT_DIR, `${baseName}.dgh.json`);
    fs.writeFileSync(file, JSON.stringify(responseObj, null, 2), "utf8");
  } catch (e) {
    console.error("❌ Error guardando respuesta DGH:", e.message);
  }
}

// =========================
// 7) Regla definitiva de médicos para DGH
//    - Default: CodigoMedico = NombreMedico (lo que Dinámica tiene registrado)
//    - Excepción: si NombreMedico corresponde a BAUTISTA (JBAUTISTA), se deja el CodigoMedico original
// =========================
function normalizarCodigoMedicoParaDgh(xmlString) {
  return xmlString.replace(
    /(<HCCLServicioResultadoExamen>[\s\S]*?<CodigoMedico>)([\s\S]*?)(<\/CodigoMedico>[\s\S]*?<NombreMedico>)([\s\S]*?)(<\/NombreMedico>)/g,
    (match, p1, codMed, p3, nomMed, p5) => {
      const cod = String(codMed).trim();
      const nom = String(nomMed).trim();
      const nomUpper = nom.toUpperCase();

      // ✅ EXCEPCIÓN (Bautista/nautista). Ajusta aquí si lo quieres más estricto.
      // Con includes("BAUTISTA") queda robusto ante variantes.
      if (nomUpper.includes("BAUTISTA")) {
        console.log(`🧑‍⚕️ Médico excepción BAUTISTA: se conserva CodigoMedico=${cod}, NombreMedico=${nom}`);
        return `${p1}${cod}${p3}${nom}${p5}`;
      }

      // ✅ Regla general: usar NombreMedico como código para DGH
      if (cod !== nom) {
        console.log(`🧑‍⚕️ Médico normalizado: CodigoMedico ${cod} -> ${nom}`);
      }
      return `${p1}${nom}${p3}${nom}${p5}`;
    }
  );
}

// =========================
// 8) Ajuste de fechas: FechaRealizacion y FechaResultado (no futuro)
// =========================
function ajustarFechasParaDgh(xmlString) {
  const now = new Date();
  const maxAllowed = new Date(now.getTime() - DGH_RESULTADO_MARGIN_MS);

  const parseIsoNoTz = (s) => {
    const m = String(s || "").match(
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/
    );
    if (!m) return null;
    const [_, Y, M, D, h, mi, se] = m;
    return new Date(
      Number(Y),
      Number(M) - 1,
      Number(D),
      Number(h),
      Number(mi),
      Number(se)
    );
  };

  const formatIsoNoMs = (d) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
      d.getDate()
    )}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  const clampTag = (tagName, label) => {
    const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "g");
    return (s) =>
      s.replace(re, (match, val) => {
        const dt = parseIsoNoTz(val);
        if (!dt) return match;

        if (dt.getTime() > maxAllowed.getTime()) {
          const fixed = formatIsoNoMs(maxAllowed);
          console.log(`⏱️ Ajuste ${label}: ${val} -> ${fixed}`);
          return `<${tagName}>${fixed}</${tagName}>`;
        }
        return match;
      });
  };

  let out = xmlString;
  out = clampTag("FechaRealizacion", "FechaRealizacion")(out);
  out = clampTag("FechaResultado", "FechaResultado")(out);
  return out;
}

// =========================
// 9) Enviar XML a DGH REST
// =========================
async function enviarXmlADgh(xmlString) {
  const url = `${DGH_BASE_URL}/api/laboratorio/RegistrarResultado/`;

  const resp = await axios.post(url, xmlString, {
    timeout: DGH_TIMEOUT_MS,
    headers: {
      "Content-Type": "application/xml",
      Accept: "application/json, application/xml;q=0.9, */*;q=0.8",
    },
    transformRequest: [(data) => data],
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    validateStatus: () => true,
  });

  return { status: resp.status, data: resp.data };
}

function evaluarRespuestaDgh(r) {
  const okHttp = r.status >= 200 && r.status < 300;
  if (!okHttp) throw new Error(`DGH HTTP ${r.status}`);

  if (typeof r.data === "object" && r.data !== null) {
    if (r.data.exito === true || r.data.Exito === true) return;

    const mi = String(r.data.mensajeInterno || "");

    // Idempotencia: si ya tenía resultado, lo tomamos como OK
    if (mi.toLowerCase().includes("ya tiene resultado")) {
      console.log("ℹ️ DGH indica duplicado: la solicitud ya tenía resultado. Se marca como OK.");
      return;
    }

    throw new Error(`DGH sin éxito: ${JSON.stringify(r.data)}`);
  }
}

// =========================
// 10) Proceso común: parsear + guardar + normalizar + enviar
// =========================
async function procesarYEnviarDgh({ xml, prefix }) {
  const { examenes } = parseResultadosXmlToJson(xml);

  console.log("✅ Exámenes recibidos:", examenes.length);

  if (examenes[0]) {
    console.log("Primer examen:", {
      IDOrigen: examenes[0].IDOrigen,
      OIDSolicitud: examenes[0].OIDSolicitud,
      CodigoServicio: examenes[0].CodigoServicio,
      NombreServicio: examenes[0].NombreServicio,
      FechaResultado: examenes[0].FechaResultado,
      CodigoMedico: examenes[0].CodigoMedico,
      NombreMedico: examenes[0].NombreMedico,
    });
  }

  const { xmlPath, jsonPath, baseName } = saveXmlAndJson({ xml, examenes, prefix });
  console.log("✅ Guardado OK:");
  console.log(" - XML:", xmlPath);
  console.log(" - JSON:", jsonPath);

  // Preparar XML para DGH:
  // 1) Médicos: CodigoMedico = NombreMedico (excepto BAUTISTA)
  // 2) Fechas: no futuro
  let xmlParaDgh = xml;
  xmlParaDgh = normalizarCodigoMedicoParaDgh(xmlParaDgh);
  xmlParaDgh = ajustarFechasParaDgh(xmlParaDgh);

  const r = await enviarXmlADgh(xmlParaDgh);
  console.log("📤 DGH response status:", r.status);
  console.log("📤 DGH response body:", r.data);

  saveDghResponse({ baseName, responseObj: r });
  evaluarRespuestaDgh(r);
}

// =========================
// 11) Servicio SOAP
// =========================
const service = {
  ServiceLaboratorio: {
    BasicHttpBinding_IServiceLaboratorio: {
      RegistrarResultado: async function (args) {
        const xml = extractXml(args);

        console.log("=== RegistrarResultado ===");
        console.log("Args keys:", Object.keys(args || {}));
        console.log("XML length:", xml.length);
        console.log(xml.slice(0, 800));

        try {
          if (DGH_SEND_MODE === "fire") {
            procesarYEnviarDgh({ xml, prefix: "RegistrarResultado" }).catch((e) => {
              console.error("❌ Error enviando a DGH (fire):", e.message);
            });
            return { return: "1" };
          } else {
            await procesarYEnviarDgh({ xml, prefix: "RegistrarResultado" });
            return { return: "1" };
          }
        } catch (e) {
          console.error("❌ Error parseando/guardando/enviando:", e.message);
          return { return: "1" };
        }
      },

      NotificarProceso: function (args) {
        const txt = extractXml(args);

        console.log("=== NotificarProceso ===");
        console.log("Args:", args);
        console.log("Payload length:", txt.length);

        try {
          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          const file = path.join(RAW_DIR, `NotificarProceso_${timestamp}.txt`);
          fs.writeFileSync(file, txt, "utf8");
          console.log("✅ NotificarProceso guardado:", file);
        } catch (e) {
          console.error("❌ Error guardando NotificarProceso:", e.message);
        }

        return { return: "1" };
      },

      RegistrarResultadoLAB: async function (args) {
        const xml = extractXml(args);

        console.log("=== RegistrarResultadoLAB ===");
        console.log("Args keys:", Object.keys(args || {}));
        console.log("XML length:", xml.length);
        console.log(xml.slice(0, 800));

        try {
          if (DGH_SEND_MODE === "fire") {
            procesarYEnviarDgh({ xml, prefix: "RegistrarResultadoLAB" }).catch((e) => {
              console.error("❌ Error enviando a DGH (fire):", e.message);
            });
            return { return: "1" };
          } else {
            await procesarYEnviarDgh({ xml, prefix: "RegistrarResultadoLAB" });
            return { return: "1" };
          }
        } catch (e) {
          console.error("❌ Error parseando/guardando/enviando:", e.message);
          return { return: "1" };
        }
      },

      ObtenerResultadoPDF: function (args) {
        console.log("=== ObtenerResultadoPDF (stub) ===");
        console.log("Args:", args);
        return { return: "1" };
      },
    },
  },
};

// =========================
// 12) Iniciar servidor
// =========================
const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Up 0.0.0.0:${PORT}`);
  console.log(`Servidor escuchando en http://localhost:${PORT}`);

  const soapServer = soap.listen(app, "/soap", service, wsdl);

  console.log(`SOAP endpoint en http://localhost:${PORT}/soap?wsdl`);
  console.log(`DGH endpoint: ${DGH_BASE_URL}/api/laboratorio/RegistrarResultado/`);
  console.log(`Modo envío: ${DGH_SEND_MODE} (fire = responde 1 y envía sin bloquear)`);
  console.log(`Margen FechaRealizacion/Resultado: ${DGH_RESULTADO_MARGIN_MS} ms`);
  console.log("Médicos: CodigoMedico=NombreMedico (excepto BAUTISTA, conserva CodigoMedico)");

  soapServer.on("request", (req) => {
    console.log("=== SOAP REQUEST (raw) ===");
    console.log(req);
  });

  soapServer.on("response", (res) => {
    console.log("=== SOAP RESPONSE (raw) ===");
    console.log(res);
  });

  soapServer.on("soapError", (err) => {
    console.log("=== SOAP ERROR ===");
    console.log(err);
  });
});
