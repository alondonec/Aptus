// Herramientas de consulta para el asistente "Preguntas (IA)". Antes se le
// mandaba al modelo el JSON completo de todos los pacientes en cada pregunta;
// con más de 2.000 pacientes eso pasa del millón de tokens y la API lo rechaza
// (además de costar varios dólares por pregunta). Ahora el modelo recibe solo
// un resumen y consulta los datos con estas herramientas, que se ejecutan aquí
// sobre los pacientes ya evaluados que envía el frontend.

const FIELDS = {
  edad: 'number',
  sexo: 'text',
  hta: 'boolean',
  dm2: 'boolean',
  erc: 'boolean',
  icc: 'boolean',
  fa: 'boolean',
  eventoCV: 'boolean',
  demencia: 'boolean',
  imc: 'number',
  fevi: 'number',
  uacr: 'number',
  creatinina: 'number',
  tfg: 'number',
  pas: 'number',
  pad: 'number',
  hba1c: 'number',
  diagnosticos: 'text',
  medicamentos: 'text',
  bloques: 'list',
};

const MAX_LIST = 200;

function normalize(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function digits(value) {
  return String(value ?? '').replace(/[^0-9]/g, '');
}

/** Ficha resumida de un paciente: lo que se devuelve en las listas. */
function summary(p, extraFields = []) {
  const row = { nombre: p.nombre, identificacion: p.identificacion };
  for (const f of extraFields) if (f in FIELDS) row[f] = p[f] ?? null;
  return row;
}

/** Un paciente coincide con una búsqueda si todas las palabras de la búsqueda
 * están en su nombre (al inicio de alguna palabra, sin tildes), o si la
 * búsqueda es un número que coincide con su identificación. */
function matchesQuery(p, query) {
  const q = normalize(query);
  if (!q) return false;
  const qDigits = digits(query);
  if (qDigits.length >= 5 && digits(p.identificacion).includes(qDigits)) return true;
  const nameWords = normalize(p.nombre).split(' ');
  return q.split(' ').every((w) => nameWords.some((n) => n.startsWith(w)));
}

function buscarPacientes(patients, { consultas }) {
  const list = Array.isArray(consultas) ? consultas.slice(0, 60) : [];
  return list.map((consulta) => {
    const found = patients.filter((p) => matchesQuery(p, consulta));
    return {
      consulta,
      encontrados: found.length,
      // Ficha completa (incluidos protocolos y bloques) de los primeros 5.
      pacientes: found.slice(0, 5),
    };
  });
}

function compare(value, operador, target, type) {
  if (operador === 'existe') return value !== null && value !== undefined && value !== '';
  if (operador === 'no_existe') return value === null || value === undefined || value === '';
  if (value === null || value === undefined) return false;
  if (type === 'list') {
    const items = (Array.isArray(value) ? value : []).map(normalize);
    return operador === 'contiene' && items.some((i) => i.includes(normalize(target)));
  }
  if (type === 'text' || operador === 'contiene') {
    const a = normalize(value);
    const b = normalize(target);
    if (operador === 'contiene') return a.includes(b);
    if (operador === '=') return a === b;
    if (operador === '!=') return a !== b;
    return false;
  }
  if (type === 'boolean') {
    const t = target === true || target === 'true' || target === 'si' || target === 'sí';
    if (operador === '=') return value === t;
    if (operador === '!=') return value !== t;
    return false;
  }
  const a = Number(value);
  const b = Number(target);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  switch (operador) {
    case '=': return a === b;
    case '!=': return a !== b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '<': return a < b;
    case '<=': return a <= b;
    default: return false;
  }
}

function filtrarPacientes(patients, input) {
  const { filtros = [], protocolo, apto, motivo_contiene, ordenar_por, orden = 'desc', campos = [] } = input || {};
  const limite = Math.min(Math.max(Number(input?.limite) || 50, 0), MAX_LIST);

  for (const f of filtros) {
    if (!(f.campo in FIELDS)) return { error: `Campo desconocido: "${f.campo}". Campos válidos: ${Object.keys(FIELDS).join(', ')}` };
  }
  let protocolName = null;
  if (protocolo) {
    const names = Object.keys(patients[0]?.protocolos || {});
    protocolName = names.find((n) => normalize(n) === normalize(protocolo)) || names.find((n) => normalize(n).includes(normalize(protocolo)));
    if (!protocolName) return { error: `Protocolo desconocido: "${protocolo}". Protocolos: ${names.join(', ')}` };
  }

  let result = patients.filter((p) => {
    for (const f of filtros) {
      if (!compare(p[f.campo], f.operador, f.valor, FIELDS[f.campo])) return false;
    }
    if (protocolName) {
      const r = p.protocolos?.[protocolName];
      if (!r) return false;
      if (typeof apto === 'boolean' && r.apto !== apto) return false;
      if (motivo_contiene && !(r.motivos || []).some((m) => normalize(m).includes(normalize(motivo_contiene)))) return false;
    }
    return true;
  });

  if (ordenar_por && FIELDS[ordenar_por] === 'number') {
    const dir = orden === 'asc' ? 1 : -1;
    result = result
      .filter((p) => Number.isFinite(Number(p[ordenar_por])) && p[ordenar_por] !== null)
      .sort((a, b) => dir * (Number(a[ordenar_por]) - Number(b[ordenar_por])));
  }

  const shownFields = [...new Set([...(ordenar_por ? [ordenar_por] : []), ...filtros.map((f) => f.campo), ...campos])].filter(
    (f) => f !== 'diagnosticos' || campos.includes('diagnosticos')
  );
  return {
    total: result.length,
    mostrando: Math.min(limite, result.length),
    pacientes: result.slice(0, limite).map((p) => {
      const row = summary(p, shownFields);
      if (protocolName) row[protocolName] = p.protocolos[protocolName];
      return row;
    }),
  };
}

/** Resumen general que va en el mensaje inicial (pequeño, sin datos por paciente). */
function datasetOverview(patients) {
  const protocols = Object.keys(patients[0]?.protocolos || {});
  const porProtocolo = Object.fromEntries(
    protocols.map((name) => {
      const aptos = patients.filter((p) => p.protocolos?.[name]?.apto).length;
      return [name, { aptos, noAptos: patients.length - aptos }];
    })
  );
  const bloques = {};
  for (const p of patients) for (const b of p.bloques || []) bloques[b] = (bloques[b] || 0) + 1;
  return {
    totalPacientes: patients.length,
    protocolos: porProtocolo,
    bloquesDeHistorias: bloques,
    camposDisponibles: FIELDS,
  };
}

const TOOLS = [
  {
    name: 'buscar_pacientes',
    description:
      'Busca pacientes por nombre (completo o parcial, sin importar tildes ni mayúsculas) o por número de identificación. Acepta varias búsquedas a la vez: úsala con todos los nombres de una lista en una sola llamada. Devuelve, para cada búsqueda, cuántos coinciden y la ficha completa de hasta 5 (datos clínicos, diagnósticos, bloques de historias clínicas donde aparece y resultado por protocolo).',
    input_schema: {
      type: 'object',
      properties: {
        consultas: { type: 'array', items: { type: 'string' }, description: 'Nombres o identificaciones a buscar, uno por elemento.' },
      },
      required: ['consultas'],
      additionalProperties: false,
    },
  },
  {
    name: 'filtrar_pacientes',
    description:
      'Cuenta y lista pacientes que cumplen condiciones sobre sus datos y/o su resultado en un protocolo. Úsala para preguntas de conteo, listas, rankings (con ordenar_por) o "quiénes no son aptos por X" (con motivo_contiene). Devuelve el total y hasta "limite" pacientes con los campos usados.',
    input_schema: {
      type: 'object',
      properties: {
        filtros: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              campo: { type: 'string', enum: Object.keys(FIELDS) },
              operador: { type: 'string', enum: ['=', '!=', '>', '>=', '<', '<=', 'contiene', 'existe', 'no_existe'] },
              valor: { description: 'Valor a comparar (número, true/false o texto). No se usa con existe/no_existe.' },
            },
            required: ['campo', 'operador'],
          },
        },
        protocolo: { type: 'string', description: 'Nombre del protocolo cuyo resultado se quiere filtrar.' },
        apto: { type: 'boolean', description: 'Con protocolo: true = solo aptos, false = solo no aptos.' },
        motivo_contiene: { type: 'string', description: 'Con protocolo y apto=false: texto que debe aparecer en alguno de los motivos de no aptitud.' },
        ordenar_por: { type: 'string', enum: Object.keys(FIELDS).filter((f) => FIELDS[f] === 'number') },
        orden: { type: 'string', enum: ['asc', 'desc'] },
        limite: { type: 'integer', description: `Cuántos pacientes listar (por defecto 50, máximo ${MAX_LIST}). Usa 0 si solo necesitas el total.` },
        campos: { type: 'array', items: { type: 'string', enum: Object.keys(FIELDS) }, description: 'Campos extra a mostrar por paciente.' },
      },
      additionalProperties: false,
    },
  },
];

function runTool(name, input, patients) {
  if (name === 'buscar_pacientes') return buscarPacientes(patients, input || {});
  if (name === 'filtrar_pacientes') return filtrarPacientes(patients, input || {});
  return { error: `Herramienta desconocida: ${name}` };
}

module.exports = { TOOLS, runTool, datasetOverview, normalize };
