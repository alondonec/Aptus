const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const multer = require('multer');
const fetch = require('node-fetch');
const FormData = require('form-data');
const cors = require('cors');
const { PDFDocument } = require('@cantoo/pdf-lib');
const db = require('./db');
const { applyTfgFallback } = require('./renalFunction');
const { createLimiter } = require('./limiter');
const { TOOLS: ASK_TOOLS, runTool: runAskTool, datasetOverview } = require('./askTools');

// Evita que un error no controlado (ej. una promesa rechazada que nadie
// esperó) tumbe todo el servidor — desde Node 15 el comportamiento por
// defecto ante un unhandledRejection es terminar el proceso. Aquí solo se
// registra el error para poder diagnosticarlo, y el servidor sigue de pie.
process.on('unhandledRejection', (reason) => {
  console.error('Rechazo de promesa no controlado:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Excepción no controlada:', err);
});

const app = express();
const PORT = process.env.PORT || 3001;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const SHEETS_SYNC_API_KEY = process.env.SHEETS_SYNC_API_KEY;
// Permite apuntar a otro servidor (por ejemplo uno falso en las pruebas locales,
// sin gastar créditos); en producción no se define y se usa la API real.
const ANTHROPIC_BASE_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const ANTHROPIC_VERSION = '2023-06-01';
const FILES_API_BETA = 'files-api-2025-04-14';
const MODEL = 'claude-sonnet-4-6';
const MAX_SPLIT_DEPTH = 3; // hasta 2^3 = 8 partes

// Cuántas historias se extraen al mismo tiempo. Las demás esperan su turno en
// el servidor en vez de cargarse todas a la vez en memoria; se puede subir
// desde Render (variable MAX_CONCURRENT_EXTRACTIONS) si la instancia lo aguanta.
const extractionLimiter = createLimiter(process.env.MAX_CONCURRENT_EXTRACTIONS || 2);
const SERVER_STARTED_AT = new Date();

function memoryMB() {
  return Math.round(process.memoryUsage().rss / 1048576);
}

// Precios oficiales de Sonnet 4.6 (USD por token). Si el modelo o su precio
// cambian, actualizar acá para que el costo estimado por historia siga
// siendo correcto.
const INPUT_PRICE_PER_TOKEN = 3 / 1_000_000;
const OUTPUT_PRICE_PER_TOKEN = 15 / 1_000_000;

// Acepta cualquier puerto de localhost (para desarrollo, ya que el puerto de
// Vite puede variar) más el/los orígenes de producción indicados en
// FRONTEND_URL (uno o varios, separados por coma; ej. el dominio de Vercel).
const allowedProdOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      const normalizedOrigin = (origin || '').replace(/\/+$/, '');
      if (!origin || /^http:\/\/localhost:\d+$/.test(origin) || allowedProdOrigins.includes(normalizedOrigin)) {
        callback(null, true);
      } else {
        callback(new Error('Origen no permitido por CORS'));
      }
    },
  })
);
// /api/ask recibe los pacientes ya evaluados de toda la base (varios MB con
// miles de pacientes); el resto de rutas mantiene el límite de 5 MB.
const askJson = express.json({ limit: '50mb' });
const defaultJson = express.json({ limit: '5mb' });
app.use((req, res, next) => (req.path === '/api/ask' ? askJson : defaultJson)(req, res, next));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024 }, // 32MB, matches Anthropic PDF request limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== 'application/pdf') {
      return cb(new Error('Solo se permiten archivos PDF'));
    }
    cb(null, true);
  },
});

const EXTRACTION_PROMPT = `Eres un extractor clínico. Analiza esta historia clínica y
devuelve ÚNICAMENTE este JSON sin texto adicional:
{name, identification (SOLO dígitos, sin prefijos como "CC-", "TI-" ni espacios),
fechaNacimiento (formato YYYY-MM-DD si el documento la indica; si no, null),
edad (number, solo como respaldo si no hay fecha de nacimiento en el documento),
phone, address, imc, peso (kg, number; solo si el IMC no viene explícito pero el
peso sí aparece en el documento), talla (metros, number, ej. 1.70; solo si el IMC
no viene explícito pero la talla sí aparece — si el documento la da en centímetros
conviértela a metros), hta (boolean), dm2 (boolean), erc (boolean), icc (boolean),
fa (boolean), uacr, fevi, eventoCV (boolean), dementia (boolean),
sexo ("F" o "M": SOLO si el documento lo indica de forma explícita — un campo Sexo/Género
o "paciente femenina/masculino" —; nunca lo deduzcas por el nombre; null si no aparece),
creatinina (number, mg/dL), tfg (number, mL/min/1.73m²: tasa de filtración glomerular /
eGFR), tfgMetodo (string: la fórmula con la que el laboratorio reportó esa TFG, "CKD-EPI",
"MDRD" o "Cockcroft-Gault"; null si no lo dice o si no hay TFG reportada) y
fechaFuncionRenal (la fecha de ese examen, en el mismo formato de fechas de abajo).
creatinina, tfg, tfgMetodo y fechaFuncionRenal salen SIEMPRE del examen de función renal
MÁS RECIENTE (por fecha) y todos del MISMO examen: ignora los exámenes anteriores. Si el
examen más reciente trae creatinina pero NO trae TFG, deja tfg en null aunque un examen
anterior sí la tuviera (Aptus la calcula con la creatinina más reciente). Si ningún
examen tiene fecha, usa el último que aparezca en el documento,
pas y pad (number, mmHg: presión arterial sistólica y diastólica del registro MÁS
RECIENTE de signos vitales o control — una sola toma, no promedios ni antecedentes;
"130/80" es pas 130 y pad 80), hba1c (number, %: hemoglobina glicosilada más reciente),
medicamentos (string: los medicamentos ACTUALES del paciente tal como figuran en la
fórmula o el plan, cada uno con su dosis, separados por "; " — usa el nombre del
principio activo en minúsculas y si solo viene un nombre comercial escribe el
genérico seguido del comercial entre paréntesis, ej. "losartán (Cozaar) 50 mg c/12h";
null si el documento no trae ninguna lista de medicamentos),
fechaUltimoACV (la fecha del evento MÁS RECIENTE de accidente cerebrovascular /
ictus, isquémico o hemorrágico) y fechaUltimoIAM (la fecha del evento MÁS RECIENTE
de síndrome coronario agudo o infarto de miocardio): formato "YYYY-MM-DD", o "YYYY-MM"
o "YYYY" si el documento solo da el mes o el año; "sin_fecha" si el documento
menciona el evento pero no da ninguna fecha; null si no hay ningún evento de ese tipo,
diagnostics}
Reglas de negación: 'niega HTA' → hta:false | no menciona → null
Para creatinina, tfg, pas, pad, hba1c, medicamentos y las fechas copia SOLO lo que
el documento dice explícitamente: no calcules la TFG a partir de la creatinina, no
estimes presión ni fechas, y usa null cuando el dato no aparece. Los números van con
punto decimal.`;

// Rangos fisiológicamente posibles de los datos clínicos extendidos. Un valor
// fuera de rango casi siempre es un error de lectura del modelo (ej. "120/80"
// leído como 12080) y es más seguro guardarlo como null que como dato falso.
const CLINICAL_RANGES = {
  creatinina: [0.1, 30],
  tfg: [1, 200],
  pas: [50, 300],
  pad: [20, 200],
  hba1c: [3, 20],
};
const EVENT_DATE_FIELDS = ['fechaUltimoACV', 'fechaUltimoIAM'];

function normalizeSexo(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['f', 'femenino', 'femenina', 'mujer'].includes(text)) return 'F';
  if (['m', 'masculino', 'hombre', 'varon', 'varón'].includes(text)) return 'M';
  return null;
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const match = String(value).replace(',', '.').match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : null;
}

/** "YYYY", "YYYY-MM" o "YYYY-MM-DD" válidos (año plausible); "sin_fecha" se
 * conserva tal cual (el evento existe pero el documento no lo fecha). */
function normalizeEventDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (text === 'sin_fecha') return text;
  const match = text.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] ? Number(match[2]) : 1;
  if (year < 1900 || year > new Date().getFullYear() + 1 || month < 1 || month > 12) return null;
  return text;
}

/** Deja los campos clínicos extendidos del paciente extraído en su formato
 * definitivo (números dentro de rango, medicamentos como un solo texto, fechas
 * válidas) sin importar cómo los haya escrito el modelo. */
function normalizeClinicalExtras(patient) {
  if (!patient || typeof patient !== 'object') return patient;
  for (const [field, [min, max]] of Object.entries(CLINICAL_RANGES)) {
    const n = toNumberOrNull(patient[field]);
    patient[field] = n !== null && n >= min && n <= max ? n : null;
  }
  patient.sexo = normalizeSexo(patient.sexo);
  patient.fechaFuncionRenal = normalizeEventDate(patient.fechaFuncionRenal);
  if (patient.fechaFuncionRenal === 'sin_fecha') patient.fechaFuncionRenal = null;
  const metodo = typeof patient.tfgMetodo === 'string' ? patient.tfgMetodo.trim().slice(0, 40) : '';
  patient.tfgMetodo = patient.tfg !== null && metodo ? metodo : null;
  const meds = Array.isArray(patient.medicamentos) ? patient.medicamentos.join('; ') : patient.medicamentos;
  patient.medicamentos = typeof meds === 'string' && meds.trim() ? meds.trim() : null;
  for (const field of EVENT_DATE_FIELDS) {
    patient[field] = normalizeEventDate(patient[field]);
  }
  return patient;
}

/** Entre varias fechas parciales elige la más reciente; "sin_fecha" solo
 * gana si no hay ninguna fecha real. */
function pickLatestEventDate(values) {
  const real = values.filter((v) => v && v !== 'sin_fecha').sort();
  if (real.length) return real[real.length - 1];
  return values.includes('sin_fecha') ? 'sin_fecha' : null;
}

/** Elimina prefijos de tipo de documento (CC-, TI-, CE-, etc.) dejando solo
 * los dígitos, para que la identificación quede en el mismo formato que
 * BD Externa. Si el valor no tiene ese patrón, se deja intacto. */
function stripIdPrefix(identification) {
  if (typeof identification !== 'string') return identification;
  return identification.replace(/^[A-Za-z]{1,4}[\s.-]*/, '').trim() || identification;
}

/** Calcula el IMC con la fórmula del CDC (peso[kg] / talla[m]²) cuando el
 * documento no lo trae explícito pero sí menciona peso y talla por separado.
 * Normaliza la talla a metros si vino en centímetros (el modelo puede no
 * hacer la conversión de forma consistente). */
function computeImcFromPesoTalla(peso, talla) {
  const pesoNum = Number(peso);
  const tallaNum = Number(talla);
  if (!Number.isFinite(pesoNum) || !Number.isFinite(tallaNum) || pesoNum <= 0 || tallaNum <= 0) {
    return null;
  }
  const tallaMetros = tallaNum > 3 ? tallaNum / 100 : tallaNum;
  const imc = pesoNum / (tallaMetros * tallaMetros);
  return Math.round(imc * 10) / 10;
}

/** Si el IMC no vino explícito en la historia, intenta completarlo a partir
 * de peso/talla extraídos del texto. `peso` se conserva en el paciente aunque
 * no haya talla: matchEngine.js lo usa como criterio de respaldo (peso > 80kg
 * ⇒ Apto) cuando de verdad no hay forma de calcular el IMC real. */
function applyImcFallback(patient) {
  if (!patient || (patient.imc !== null && patient.imc !== undefined && patient.imc !== '')) {
    return patient;
  }
  const computed = computeImcFromPesoTalla(patient.peso, patient.talla);
  if (computed !== null) {
    patient.imc = computed;
  }
  return patient;
}

function translateAnthropicError(message) {
  if (!message) return 'Error desconocido al procesar el PDF';
  if (message.includes('credit balance is too low')) {
    return 'La cuenta de Anthropic no tiene saldo suficiente para procesar PDFs. Ve a console.anthropic.com → Plans & Billing para agregar créditos.';
  }
  if (isPdfTooBigError(message)) {
    return 'Este PDF es demasiado extenso para procesarse, incluso dividiéndolo en partes más pequeñas. Intenta reducir la resolución de los escaneos o separarlo manualmente en documentos más cortos.';
  }
  return message;
}

// Un PDF "demasiado grande" para una sola solicitud: porque supera el contexto
// del modelo o porque tiene más páginas de las que acepta la API (600). En ambos
// casos la solución es la misma: dividirlo en partes más pequeñas.
function isPdfTooBigError(message) {
  if (!message) return false;
  return (
    message.includes('prompt is too long') ||
    message.includes('maximum context length') ||
    /maximum of \d+ PDF pages/i.test(message)
  );
}

/** Divide un PDF en `numParts` documentos independientes (por rango de
 * páginas). Si el documento tiene menos páginas que partes solicitadas,
 * devuelve el buffer original sin dividir (el llamador debe detectar esto).
 * Muchas historias clínicas exportadas desde sistemas EMR vienen protegidas
 * contra edición/impresión pero sin contraseña de usuario real (password
 * vacía) — se intenta desencriptar con password vacía, que es el caso común.
 * Si el documento tiene una contraseña de usuario real, se lanza un error
 * claro en vez de producir páginas con contenido corrupto. */
async function splitPdfBuffer(buffer, numParts) {
  let src;
  try {
    src = await PDFDocument.load(buffer, { ignoreEncryption: true, password: '' });
  } catch (err) {
    throw new Error(
      'Este PDF está protegido con una contraseña real y es demasiado extenso para procesarse en una sola solicitud. Quítale la contraseña con un lector de PDF antes de subirlo.'
    );
  }
  if (src.isEncrypted) {
    throw new Error(
      'Este PDF está protegido con una contraseña real y es demasiado extenso para procesarse en una sola solicitud. Quítale la contraseña con un lector de PDF antes de subirlo.'
    );
  }
  const totalPages = src.getPageCount();
  if (totalPages < numParts) return [buffer];

  const chunkSize = Math.ceil(totalPages / numParts);
  const buffers = [];
  for (let start = 0; start < totalPages; start += chunkSize) {
    const end = Math.min(start + chunkSize, totalPages);
    const doc = await PDFDocument.create();
    const indices = Array.from({ length: end - start }, (_, i) => start + i);
    const pages = await doc.copyPages(src, indices);
    pages.forEach((p) => doc.addPage(p));
    buffers.push(Buffer.from(await doc.save()));
  }
  return buffers;
}

/** Combina los pacientes extraídos de varias partes de un mismo PDF dividido:
 * para cada campo estructurado se toma el primer valor no nulo encontrado, y
 * los diagnósticos de todas las partes se concatenan para no perder texto. */
function mergePatientResults(results) {
  const fields = [
    'name', 'identification', 'edad', 'fechaNacimiento', 'phone', 'address',
    'imc', 'peso', 'talla', 'hta', 'dm2', 'erc', 'icc', 'fa', 'uacr', 'fevi', 'eventoCV', 'dementia',
    'pas', 'pad', 'hba1c', 'sexo',
  ];
  const merged = {};
  for (const field of fields) {
    merged[field] = null;
    for (const r of results) {
      const value = r?.[field];
      if (value !== null && value !== undefined && value !== '') {
        merged[field] = value;
        break;
      }
    }
  }
  const diagnosticsParts = results
    .map((r) => (Array.isArray(r?.diagnostics) ? r.diagnostics.join(' ') : r?.diagnostics))
    .filter((d) => d && String(d).trim().length > 0);
  merged.diagnostics = diagnosticsParts.length ? diagnosticsParts.join(' ') : null;

  // Medicamentos: la unión de las listas de todas las partes (sin repetir).
  const medicationItems = results
    .flatMap((r) => (r?.medicamentos ? String(r.medicamentos).split(';') : []))
    .map((m) => m.trim())
    .filter(Boolean);
  const uniqueMedications = [...new Map(medicationItems.map((m) => [m.toLowerCase(), m])).values()];
  merged.medicamentos = uniqueMedications.length ? uniqueMedications.join('; ') : null;

  for (const field of EVENT_DATE_FIELDS) {
    merged[field] = pickLatestEventDate(results.map((r) => r?.[field]));
  }

  // Función renal: creatinina, TFG, método y fecha se toman juntos de la parte
  // con el examen más reciente (no campo por campo), para no mezclar un
  // examen con otro.
  const withRenal = results.filter((r) => r && (r.creatinina != null || r.tfg != null));
  const latestRenal =
    [...withRenal].sort((a, b) => String(a.fechaFuncionRenal ?? '').localeCompare(String(b.fechaFuncionRenal ?? ''))).pop() ||
    null;
  for (const field of ['creatinina', 'tfg', 'tfgMetodo', 'fechaFuncionRenal']) {
    merged[field] = latestRenal?.[field] ?? null;
  }
  return merged;
}

/** Extrae los datos de un PDF, dividiéndolo automáticamente en partes más
 * pequeñas si el modelo responde que el documento supera su límite de
 * contexto, y combinando los resultados de cada parte al final. */
async function extractPatientWithSplitting(buffer, filename, depth = 0) {
  try {
    const fileId = await uploadFileToAnthropic(buffer, filename);
    return [await extractPatientFromFile(fileId)];
  } catch (err) {
    if (!isPdfTooBigError(err.message) || depth >= MAX_SPLIT_DEPTH) {
      throw err;
    }
    const parts = await splitPdfBuffer(buffer, 2);
    if (parts.length < 2) throw err; // no se pudo dividir más (p. ej. una sola página)

    console.log(`PDF "${filename}" supera el límite de contexto — dividiendo en ${parts.length} partes (profundidad ${depth + 1})`);
    const results = [];
    for (let i = 0; i < parts.length; i++) {
      const partResults = await extractPatientWithSplitting(parts[i], `${filename}-part${i + 1}`, depth + 1);
      results.push(...partResults);
    }
    return results;
  }
}

async function uploadFileToAnthropic(buffer, filename) {
  const form = new FormData();
  form.append('file', buffer, { filename, contentType: 'application/pdf' });

  const response = await fetch(`${ANTHROPIC_BASE_URL}/v1/files`, {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': FILES_API_BETA,
      ...form.getHeaders(),
    },
    body: form,
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.error?.message || `Files API respondió con estado ${response.status}`;
    throw new Error(message);
  }
  return data.id;
}

async function extractPatientFromFile(fileId) {
  const response = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': FILES_API_BETA,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: { type: 'file', file_id: fileId },
            },
            {
              type: 'text',
              text: EXTRACTION_PROMPT,
            },
          ],
        },
      ],
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.error?.message || `Messages API respondió con estado ${response.status}`;
    throw new Error(message);
  }

  if (data.stop_reason === 'refusal') {
    throw new Error('El modelo rechazó procesar este documento');
  }

  const textBlock = (data.content || []).find((block) => block.type === 'text');
  if (!textBlock) {
    throw new Error('La respuesta del modelo no contiene texto');
  }

  const patient = parsePatientJSON(textBlock.text);
  if (patient && typeof patient === 'object') {
    patient.identification = stripIdPrefix(patient.identification);
    normalizeClinicalExtras(patient);
  }
  return { patient, usage: data.usage || null };
}

/** Extrae y parsea el JSON devuelto por el modelo, tolerando que lo envuelva
 * en bloques de código markdown pese a que se le pida no hacerlo. */
function extractJSON(rawText, openChar, closeChar) {
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  if (!cleaned.startsWith(openChar)) {
    const start = cleaned.indexOf(openChar);
    const end = cleaned.lastIndexOf(closeChar);
    if (start !== -1 && end !== -1) {
      cleaned = cleaned.slice(start, end + 1);
    }
  }
  return JSON.parse(cleaned);
}

function parsePatientJSON(rawText) {
  try {
    return extractJSON(rawText, '{', '}');
  } catch (err) {
    throw new Error('No se pudo interpretar el JSON devuelto por el modelo');
  }
}

const KEYWORD_SUGGESTION_PROMPT = (criterionName) => `Eres un asistente clínico. Para el término médico
"${criterionName}" en español (contexto: historias clínicas colombianas), genera una lista de palabras
clave y variantes de escritura que podrían aparecer en el texto libre de diagnósticos, para detectarlo
mediante búsqueda literal de texto (sin corrección automática de tildes).

Incluye: el término con y sin tilde, sinónimos clínicos comunes, abreviaturas usuales, y el nombre en
texto de condiciones relacionadas con códigos CIE-10 si aplica. Entre 6 y 15 variantes.

Devuelve ÚNICAMENTE un arreglo JSON de strings en minúsculas, sin texto adicional.
Ejemplo de formato: ["cáncer", "cancer", "neoplasia", "tumor maligno"]`;

function parseKeywordArray(rawText) {
  let parsed;
  try {
    parsed = extractJSON(rawText, '[', ']');
  } catch (err) {
    throw new Error('No se pudo interpretar las palabras clave devueltas por el modelo');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('No se pudo interpretar las palabras clave devueltas por el modelo');
  }
  return parsed
    .filter((k) => typeof k === 'string' && k.trim())
    .map((k) => k.trim().toLowerCase());
}

async function suggestKeywordsForCriterion(criterionName) {
  const response = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 512,
      messages: [{ role: 'user', content: KEYWORD_SUGGESTION_PROMPT(criterionName) }],
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.error?.message || `Messages API respondió con estado ${response.status}`;
    throw new Error(message);
  }

  const textBlock = (data.content || []).find((block) => block.type === 'text');
  if (!textBlock) {
    throw new Error('La respuesta del modelo no contiene texto');
  }

  return parseKeywordArray(textBlock.text);
}

app.post('/extract-pdf', upload.single('file'), async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY no está configurada en el servidor');
    }
    if (!req.file) {
      throw new Error('No se recibió ningún archivo PDF');
    }

    const queuedAt = Date.now();
    const before = extractionLimiter.stats();
    const results = await extractionLimiter.run(() => {
      const waitedMs = Date.now() - queuedAt;
      console.log(
        `[extract] inicia "${req.file.originalname}" (${(req.file.size / 1048576).toFixed(1)} MB) tras esperar ${Math.round(waitedMs / 1000)}s | en cola al llegar: ${before.queued} | rss=${memoryMB()}MB`
      );
      return extractPatientWithSplitting(req.file.buffer, req.file.originalname);
    });
    console.log(`[extract] listo "${req.file.originalname}" | rss=${memoryMB()}MB | ${JSON.stringify(extractionLimiter.stats())}`);
    const patients = results.map((r) => r.patient);
    const patient = applyTfgFallback(
      applyImcFallback(patients.length > 1 ? mergePatientResults(patients) : patients[0])
    );

    // Costo real (no estimado): suma los tokens de entrada/salida de todas las
    // llamadas al modelo que hizo falta hacer para esta historia (una sola,
    // o varias si el PDF se tuvo que dividir), usando el uso que devuelve la
    // propia API de Anthropic en cada respuesta.
    const totalUsage = results.reduce(
      (acc, r) => ({
        inputTokens: acc.inputTokens + (r.usage?.input_tokens || 0),
        outputTokens: acc.outputTokens + (r.usage?.output_tokens || 0),
      }),
      { inputTokens: 0, outputTokens: 0 }
    );
    const costUsd =
      totalUsage.inputTokens * INPUT_PRICE_PER_TOKEN + totalUsage.outputTokens * OUTPUT_PRICE_PER_TOKEN;

    res.json({
      success: true,
      patient,
      splitInto: results.length > 1 ? results.length : undefined,
      costUsd,
      inputTokens: totalUsage.inputTokens,
      outputTokens: totalUsage.outputTokens,
    });
  } catch (err) {
    const message = translateAnthropicError(err.message);
    console.error('Error en /extract-pdf:', err.message);
    res.status(500).json({ success: false, error: message });
  }
});

app.post('/suggest-keywords', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY no está configurada en el servidor');
    }
    const criterionName = req.body?.criterionName?.trim();
    if (!criterionName) {
      throw new Error('Se requiere el nombre del criterio');
    }

    const keywords = await suggestKeywordsForCriterion(criterionName);
    res.json({ success: true, keywords });
  } catch (err) {
    const message = translateAnthropicError(err.message);
    console.error('Error en /suggest-keywords:', err.message);
    res.status(500).json({ success: false, error: message });
  }
});

// Convierte el texto libre de un protocolo (criterios de inclusión/exclusión,
// pegados tal cual del documento del estudio) en el árbol de criterios que
// entiende Aptus (hojas + grupos AND/OR anidados). Le enseña al modelo el
// esquema exacto y, sobre todo, la convención de "revisar manualmente": si el
// criterio depende de un dato que Aptus no extrae de las historias (dosis de
// medicamentos, duración de un tratamiento, tabaquismo, LDL u otro lab puntual
// que no sea de los numéricos de abajo), debe devolver un criterio
// personalizado con keywords vacío y la etiqueta terminada en "(revisar
// manualmente)" — así el criterio queda visible en el árbol pero no bloquea a
// todos los pacientes por falta de un dato que nunca vamos a tener.
const PROTOCOL_PARSE_PROMPT = (text) => `Eres un asistente que convierte los criterios de inclusión y exclusión
de un protocolo de investigación clínica (texto libre, tal como viene en el documento del estudio) en un árbol
de criterios estructurado en JSON, para la herramienta Aptus.

CAMPOS ESTRUCTURADOS DISPONIBLES (con datos reales extraídos de las historias clínicas) — usa el campo "field"
con uno de estos valores cuando el criterio se refiera exactamente a esto:
- Booleanos (operator "true" = debe estar presente, "false" = debe estar ausente): hta, dm2, erc, icc, fa,
  eventoCV (evento cardiovascular previo), dementia
- Numéricos (operator uno de "<", "<=", ">", ">=", con "value" numérico): edad, imc, uacr (cociente
  albúmina/creatinina en orina, ALB/CRE, mg/g), fevi (%), creatinina (creatinina sérica, mg/dL), tfg (tasa de
  filtración glomerular, mL/min), pas (presión arterial sistólica, mmHg), pad (presión arterial diastólica,
  mmHg), hba1c (hemoglobina glicosilada, %). Un rango "entre A y B" es un grupo AND con dos hojas: el campo >= A
  y el campo <= B (límites incluidos salvo que el texto diga lo contrario). Una condición como "PAS > 180 o
  PAD > 110" es un grupo OR con una hoja por campo.
- Fechas de eventos (operator "within_months", con "value" = número de meses): fechaUltimoACV (accidente
  cerebrovascular / ictus) y fechaUltimoIAM (síndrome coronario agudo o infarto de miocardio). Úsalos cuando
  el criterio dice que el evento ocurrió (o NO debe haber ocurrido, si está en exclusión) "en los últimos N
  meses" (convierte semanas y años a meses). Si el criterio no pone ventana de tiempo, usa en cambio un
  criterio personalizado con palabras clave.
- Medicamentos: Aptus extrae la lista de medicamentos actuales de cada paciente y la busca junto con los
  diagnósticos. Un criterio de "uso de" un medicamento o de una clase (IECA, ARA-II, estatinas, espironolactona,
  insulina, etc.) es field:"custom", operator:"true", con "keywords" = los nombres genéricos de todos los
  fármacos de la clase (y los comerciales más comunes) más el nombre de la clase. NO es "revisar manualmente".

CUALQUIER OTRA condición (un diagnóstico específico, un antecedente, un procedimiento) que NO sea uno de los
campos de arriba pero que SÍ se pueda buscar como texto en los diagnósticos de la historia clínica: usa
field:"custom", operator:"true", un "label" descriptivo, y "keywords" con 4-10 variantes en español (con y sin
tilde, sinónimos clínicos, abreviaturas) que probablemente aparezcan en el texto libre de diagnósticos.

IMPORTANTE sobre operator:"true"/"false" en criterios booleanos (estructurados o "custom") dentro de
exclusionCriteria: usa SIEMPRE operator:"true" para representar la condición tal como está descrita — el
arreglo de exclusión ya interpreta por sí solo que cumplir el criterio activa la exclusión. Ejemplo: "Cáncer
activo" como criterio de exclusión es {"field":"custom","operator":"true","label":"Cáncer activo",...} (NO
"false") — poner "false" invertiría la lógica y dejaría pasar exactamente a los pacientes que se querían
excluir. Usa operator:"false" únicamente cuando el texto pida explícitamente lo contrario de un campo
estructurado dentro de inclusionCriteria (ej. "sin antecedente de demencia" como requisito de inclusión).

CRITERIOS QUE APTUS NO PUEDE EVALUAR AUTOMÁTICAMENTE porque dependen de un dato que NUNCA se extrae de las
historias clínicas — la dosis o la duración de un tratamiento con un medicamento, tabaquismo/hábito
tabáquico, o un valor de laboratorio puntual distinto a los numéricos de arriba (LDL, triglicéridos, potasio,
etc.):
usa igual field:"custom", operator:"true", pero deja "keywords" como un arreglo VACÍO [] y termina el "label"
con " (revisar manualmente)". Esto dice claramente que el criterio existe pero requiere que un humano lo
confirme — nunca inventes keywords para intentar adivinar esto desde el texto de diagnósticos.

LÓGICA Y AGRUPACIÓN: el texto suele describir "al menos uno de" / "cualquiera de" / opciones con letras
(A, B, C) — eso es un grupo {"type":"group","logicalOperator":"OR","label":"...","children":[...]}. Una lista
numerada secuencial o condiciones unidas con "y" es AND: o bien varios elementos sueltos en el arreglo del
nivel donde estés (el arreglo siempre se evalúa como AND), o un grupo explícito
{"type":"group","logicalOperator":"AND","label":"...","children":[...]} si necesitas anidarlo dentro de un OR.
Cuando el texto pide "dos o más de los siguientes", "al menos 3 de estos factores" o similar (un número
mínimo de condiciones de una lista, distinto de "uno" y de "todas"), usa un grupo
{"type":"group","logicalOperator":"AT_LEAST","minCount":N,"label":"...","children":[...]} con N igual al mínimo
que pide el texto, y como hijos cada factor de la lista — NUNCA expandas eso en todas las combinaciones
posibles con OR/AND. Si un factor de la lista combina dos condiciones (ej. "diabetes y además IMC ≥ 30"), ese
factor es un hijo que a su vez es un grupo AND. Los grupos pueden anidarse a cualquier profundidad.

Cada hoja necesita: {"field", "operator", "value" (solo si es numérico), "label", "keywords" (solo si
field:"custom")}. No incluyas "id" en ningún nodo — Aptus se lo asigna después.

Ejemplo de un criterio real ya resuelto así (para que veas el patrón completo, incluyendo el caso de "revisar
manualmente" anidado dentro de un OR dentro de un AND dentro de un OR, y un criterio numérico de laboratorio):
Texto: "Edad ≥ 18. Al menos uno de: (a) Evento cardiovascular, (b) Enfermedad coronaria intervenida, (c) DM2 con
complicaciones y que tenga más de 65 años, o tabaquismo activo, o TFG menor a 45."
JSON:
[
  {"field":"edad","operator":">=","value":18,"label":"Edad"},
  {"type":"group","logicalOperator":"OR","label":"Al menos uno de","children":[
    {"field":"custom","operator":"true","label":"Evento cardiovascular","keywords":["infarto","infarto agudo de miocardio","iam","acv","accidente cerebrovascular","sindrome coronario agudo"]},
    {"field":"custom","operator":"true","label":"Enfermedad coronaria intervenida","keywords":["angioplastia","stent coronario","bypass coronario","revascularización coronaria","enfermedad coronaria multivaso"]},
    {"type":"group","logicalOperator":"AND","label":"DM2 con complicaciones y...","children":[
      {"field":"custom","operator":"true","label":"Diabetes mellitus tipo 2 con complicaciones","keywords":["nefropatía diabética","retinopatía diabética","neuropatía diabética"]},
      {"type":"group","logicalOperator":"OR","label":"Edad > 65, o tabaquismo activo, o TFG < 45","children":[
        {"field":"edad","operator":">","value":65,"label":"Edad"},
        {"field":"custom","operator":"true","label":"Tabaquismo activo (revisar manualmente)","keywords":[]},
        {"field":"tfg","operator":"<","value":45,"label":"TFG"}
      ]}
    ]}
  ]}
]

Ahora convierte este texto (que puede incluir tanto criterios de inclusión como de exclusión, normalmente bajo
encabezados como "Criterios de inclusión" / "Criterios de exclusión" — si no hay una sección de exclusión
clara, deja ese arreglo vacío):

"""
${text}
"""

Devuelve ÚNICAMENTE este JSON, sin texto adicional: {"inclusionCriteria": [...], "exclusionCriteria": [...]}`;

async function parseProtocolCriteriaFromText(text) {
  const response = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: 'user', content: PROTOCOL_PARSE_PROMPT(text) }],
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.error?.message || `Messages API respondió con estado ${response.status}`;
    throw new Error(message);
  }

  const textBlock = (data.content || []).find((block) => block.type === 'text');
  if (!textBlock) {
    throw new Error('La respuesta del modelo no contiene texto');
  }

  const parsed = extractJSON(textBlock.text, '{', '}');
  return {
    inclusionCriteria: Array.isArray(parsed.inclusionCriteria) ? parsed.inclusionCriteria : [],
    exclusionCriteria: Array.isArray(parsed.exclusionCriteria) ? parsed.exclusionCriteria : [],
    usage: data.usage || null,
  };
}

app.post('/parse-protocol-criteria', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY no está configurada en el servidor');
    }
    const text = req.body?.text?.trim();
    if (!text) {
      throw new Error('Se requiere el texto de los criterios');
    }

    const { inclusionCriteria, exclusionCriteria, usage } = await parseProtocolCriteriaFromText(text);
    const costUsd =
      (usage?.input_tokens || 0) * INPUT_PRICE_PER_TOKEN + (usage?.output_tokens || 0) * OUTPUT_PRICE_PER_TOKEN;

    res.json({ success: true, inclusionCriteria, exclusionCriteria, costUsd });
  } catch (err) {
    const message = translateAnthropicError(err.message);
    console.error('Error en /parse-protocol-criteria:', err.message);
    res.status(500).json({ success: false, error: message || 'No se pudo interpretar el texto del protocolo' });
  }
});

// Precio del caché de prompts (multiplicadores sobre el precio base de
// entrada), para poder reportar el costo real de cada pregunta. La primera
// pregunta de una sesión "escribe" el caché (más cara), las siguientes leen
// de ahí si Aptus vuelve a enviar los mismos datos dentro de los ~5 minutos
// de vigencia — mucho más barato que reprocesar todo de nuevo.
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

const ASK_SYSTEM_PROMPT = `Eres un asistente que responde preguntas sobre los pacientes y protocolos cargados
en Aptus, una herramienta de preselección clínica. No ves los datos de todos los pacientes de una vez: recibes
un resumen general y consultas el detalle con las herramientas buscar_pacientes (por nombre o identificación)
y filtrar_pacientes (conteos, listas, rankings y motivos de no aptitud).

Reglas:
- Responde ÚNICAMENTE con base en lo que devuelven las herramientas y el resumen. Si algo no está en los datos,
  dilo claramente en vez de inventar.
- Para una lista de nombres, búscalos todos en una sola llamada a buscar_pacientes. Si un nombre no aparece o
  coincide con varios pacientes, dilo.
- Responde en español, de forma breve y directa (no repitas la pregunta, no agregues disclaimers largos).
- La respuesta se muestra como texto plano: no uses Markdown (ni tablas, ni **negritas**, ni encabezados #).
  Para listas usa una línea por elemento que empiece con "- ".
- Cada paciente ya trae su resultado de elegibilidad calculado por la herramienta (campo "protocolos"): úsalo tal
  cual en vez de volver a evaluar los criterios tú mismo.
- "bloques" son los bloques de carga de historias clínicas (PDF) en los que aparece el paciente; si la lista está
  vacía, el paciente no viene de ninguna historia cargada en Aptus (por ejemplo, de BD Externa).`;

// Tope de rondas de herramientas por pregunta: evita un ciclo sin fin si el
// modelo sigue pidiendo consultas.
const MAX_ASK_TOOL_ROUNDS = 8;

app.post('/api/ask', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY no está configurada en el servidor');
    }
    const question = req.body?.question?.trim();
    const patients = req.body?.patients;
    if (!question) {
      throw new Error('Se requiere una pregunta');
    }
    if (!Array.isArray(patients)) {
      throw new Error('Se requieren los datos de pacientes');
    }

    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: `Resumen de los datos (JSON):\n${JSON.stringify(datasetOverview(patients))}` },
          { type: 'text', text: `Pregunta: ${question}` },
        ],
      },
    ];
    const usageTotal = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    let answer = null;

    for (let round = 0; round <= MAX_ASK_TOOL_ROUNDS && answer === null; round += 1) {
      const response = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 4096,
          system: [{ type: 'text', text: ASK_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          tools: ASK_TOOLS,
          // En la última ronda ya no se ofrecen herramientas: el modelo debe responder con lo que tiene.
          ...(round === MAX_ASK_TOOL_ROUNDS ? { tool_choice: { type: 'none' } } : {}),
          messages,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        const message = data?.error?.message || `Messages API respondió con estado ${response.status}`;
        throw new Error(message);
      }
      const usage = data.usage || {};
      usageTotal.input += usage.input_tokens || 0;
      usageTotal.cacheWrite += usage.cache_creation_input_tokens || 0;
      usageTotal.cacheRead += usage.cache_read_input_tokens || 0;
      usageTotal.output += usage.output_tokens || 0;

      if (data.stop_reason === 'refusal') {
        throw new Error('El modelo rechazó responder esta pregunta');
      }
      if (data.stop_reason === 'tool_use') {
        messages.push({ role: 'assistant', content: data.content });
        const results = data.content
          .filter((block) => block.type === 'tool_use')
          .map((block) => ({
            type: 'tool_result',
            tool_use_id: block.id,
            content: JSON.stringify(runAskTool(block.name, block.input, patients)),
          }));
        messages.push({ role: 'user', content: results });
        continue;
      }
      answer = (data.content || [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim() || 'No se recibió respuesta del modelo.';
    }

    const costUsd =
      usageTotal.input * INPUT_PRICE_PER_TOKEN +
      usageTotal.cacheWrite * INPUT_PRICE_PER_TOKEN * CACHE_WRITE_MULTIPLIER +
      usageTotal.cacheRead * INPUT_PRICE_PER_TOKEN * CACHE_READ_MULTIPLIER +
      usageTotal.output * OUTPUT_PRICE_PER_TOKEN;

    res.json({ success: true, answer, costUsd });
  } catch (err) {
    // translateAnthropicError habla de PDFs cuando el contexto se desborda: aquí
    // no hay PDF, así que el mensaje se ajusta a una pregunta.
    const message = isPdfTooBigError(err.message)
      ? 'La pregunta necesitó más datos de los que el asistente puede leer de una vez. Intenta acotarla (por ejemplo, menos pacientes o un solo protocolo).'
      : translateAnthropicError(err.message);
    console.error('Error en /api/ask:', err.message);
    res.status(500).json({ success: false, error: message });
  }
});

// Requiere una API key para el endpoint de sincronización desde Google
// Sheets (Apps Script llama desde fuera del navegador, no puede depender de
// CORS como control de acceso). El resto de la API queda como está.
function requireSyncApiKey(req, res, next) {
  if (!SHEETS_SYNC_API_KEY || req.get('x-api-key') !== SHEETS_SYNC_API_KEY) {
    return res.status(401).json({ success: false, error: 'API key inválida o no configurada' });
  }
  next();
}

// ---- Pacientes (persistidos en SQLite) ----

app.get('/api/patients', (req, res) => {
  try {
    res.json({ success: true, patients: db.getAllPatients() });
  } catch (err) {
    console.error('Error en GET /api/patients:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/patients', (req, res) => {
  try {
    const patient = db.insertPatient(req.body || {});
    res.status(201).json({ success: true, patient });
  } catch (err) {
    console.error('Error en POST /api/patients:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reemplazo masivo — usado para restaurar un respaldo JSON completo.
app.put('/api/patients', (req, res) => {
  try {
    const incoming = req.body?.patients;
    if (!Array.isArray(incoming)) {
      return res.status(400).json({ success: false, error: 'Se esperaba un arreglo "patients"' });
    }
    const patients = db.replaceAllPatients(incoming);
    res.json({ success: true, patients });
  } catch (err) {
    console.error('Error en PUT /api/patients:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/patients/:id', (req, res) => {
  try {
    const patient = db.updatePatient(req.params.id, req.body || {});
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Paciente no encontrado' });
    }
    res.json({ success: true, patient });
  } catch (err) {
    console.error('Error en PUT /api/patients/:id:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/patients/:id', (req, res) => {
  try {
    const deleted = db.deletePatient(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Paciente no encontrado' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error en DELETE /api/patients/:id:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Elimina todos los pacientes — usado por el botón "Vaciar Base Maestra".
app.delete('/api/patients', (req, res) => {
  try {
    const deletedCount = db.deleteAllPatients();
    res.json({ success: true, deletedCount });
  } catch (err) {
    console.error('Error en DELETE /api/patients:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Sincronización de estado del paciente desde las Matrices Pre-Screening en
// Google Sheets (Apps Script). Una Clasificación Final no vacía excluye al
// paciente de toda evaluación de elegibilidad futura en Aptus — ver
// getGlobalExclusion en frontend/src/utils/matchEngine.js. Solo actualiza
// pacientes que ya existen en Base Maestra, nunca crea pacientes nuevos.
app.post('/api/sync/patient-status', requireSyncApiKey, (req, res) => {
  try {
    const updates = req.body?.updates;
    if (!Array.isArray(updates)) {
      return res.status(400).json({ success: false, error: 'Se esperaba un arreglo "updates"' });
    }
    const result = db.applyPatientStatusSync(updates);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Error en POST /api/sync/patient-status:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---- Protocolos (persistidos en SQLite) ----

app.get('/api/protocols', (req, res) => {
  try {
    res.json({ success: true, protocols: db.getAllProtocols() });
  } catch (err) {
    console.error('Error en GET /api/protocols:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/protocols', (req, res) => {
  try {
    if (!req.body?.name) {
      return res.status(400).json({ success: false, error: 'El protocolo requiere un nombre' });
    }
    const protocol = db.insertProtocol(req.body);
    res.status(201).json({ success: true, protocol });
  } catch (err) {
    console.error('Error en POST /api/protocols:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reemplazo masivo — usado para restaurar un respaldo JSON completo.
app.put('/api/protocols', (req, res) => {
  try {
    const incoming = req.body?.protocols;
    if (!Array.isArray(incoming)) {
      return res.status(400).json({ success: false, error: 'Se esperaba un arreglo "protocols"' });
    }
    const protocols = db.replaceAllProtocols(incoming);
    res.json({ success: true, protocols });
  } catch (err) {
    console.error('Error en PUT /api/protocols:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/protocols/:id', (req, res) => {
  try {
    const protocol = db.updateProtocol(req.params.id, req.body || {});
    if (!protocol) {
      return res.status(404).json({ success: false, error: 'Protocolo no encontrado' });
    }
    res.json({ success: true, protocol });
  } catch (err) {
    console.error('Error en PUT /api/protocols/:id:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/protocols/:id', (req, res) => {
  try {
    const deleted = db.deleteProtocol(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Protocolo no encontrado' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error en DELETE /api/protocols/:id:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---- Bloques de carga de Historias Clínicas (persistidos en SQLite, antes
// vivían solo en localStorage del navegador — por eso no se veían al abrir la
// app desde otro dispositivo/entorno).

app.get('/api/historia-lotes', (req, res) => {
  try {
    res.json({ success: true, lotes: db.getAllHistoriaLotes() });
  } catch (err) {
    console.error('Error en GET /api/historia-lotes:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/historia-lotes', (req, res) => {
  try {
    const incoming = req.body?.lotes;
    if (!Array.isArray(incoming)) {
      return res.status(400).json({ success: false, error: 'Se esperaba un arreglo "lotes"' });
    }
    const lotes = db.replaceAllHistoriaLotes(incoming);
    res.json({ success: true, lotes });
  } catch (err) {
    console.error('Error en PUT /api/historia-lotes:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/historia-items', (req, res) => {
  try {
    res.json({ success: true, items: db.getAllHistoriaItems() });
  } catch (err) {
    console.error('Error en GET /api/historia-items:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/historia-items', (req, res) => {
  try {
    const incoming = req.body?.items;
    if (!Array.isArray(incoming)) {
      return res.status(400).json({ success: false, error: 'Se esperaba un arreglo "items"' });
    }
    const items = db.replaceAllHistoriaItems(incoming);
    res.json({ success: true, items });
  } catch (err) {
    console.error('Error en PUT /api/historia-items:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/health', (req, res) => {
  // Además del estado, expone tiempo encendido y memoria: si la instancia se
  // reinicia (por ejemplo por falta de memoria) se nota porque uptimeSeconds
  // vuelve a empezar de cero.
  const mem = process.memoryUsage();
  res.json({
    status: 'ok',
    hasApiKey: Boolean(ANTHROPIC_API_KEY),
    startedAt: SERVER_STARTED_AT.toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    memory: { rssMB: Math.round(mem.rss / 1048576), heapUsedMB: Math.round(mem.heapUsed / 1048576) },
    extractions: extractionLimiter.stats(),
    commit: process.env.RENDER_GIT_COMMIT ? process.env.RENDER_GIT_COMMIT.slice(0, 7) : null,
  });
});

// Multer / general error handler
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const message =
    err.code === 'LIMIT_FILE_SIZE'
      ? 'El PDF supera los 32 MB que acepta la extracción. Comprímelo o divídelo en dos archivos antes de subirlo.'
      : err.message || 'Error desconocido';
  res.status(400).json({ success: false, error: message });
});

const server = app.listen(PORT, () => {
  console.log(`Aptus backend escuchando en http://localhost:${PORT}`);
});
// El balanceador de Render mantiene las conexiones abiertas más tiempo que el
// valor por defecto de Node (5 s): si el servidor las cierra antes, la
// siguiente petición puede chocar con una conexión ya cerrada y fallar.
server.keepAliveTimeout = 120 * 1000;
server.headersTimeout = 125 * 1000;
