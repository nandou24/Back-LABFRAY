const mongoose = require('mongoose');
const RecepcionSucursal = require('../../models/Gestion/RecepcionSucursal');
const MuestraLaboratorio = require('../../models/Gestion/MuestraLaboratorio');
const SolicitudAtencion = require('../../models/Gestion/SolicitudAtencion');
const RecepcionMuestras = require('../../models/Gestion/RecepcionMuestras');
const Sucursal = require('../../models/Mantenimiento/Sucursal');
const RecHumano = require('../../models/Mantenimiento/RecHumano');

const MAX_DOCUMENTOS = 500;
const MAX_FILAS = 5000;
const id = valor => String(valor?._id ?? valor ?? '');
const esId = valor => /^[a-f0-9]{24}$/i.test(id(valor));
const texto = valor => typeof valor === 'string' ? valor.trim() : '';
const nombre = (...partes) => partes.map(texto).filter(Boolean).join(' ');
const normalizar = valor => texto(valor).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
const fecha = valor => valor instanceof Date && Number.isFinite(valor.getTime()) ? valor.toISOString() : null;
const fallo = (status, codigo, msg) => Object.assign(new Error(msg), { status, codigo });
const disponible = (codigo = '', motivo = '') => ({ elegible: !codigo, codigoBloqueo: codigo || null, motivoBloqueo: motivo || null });

// ====== Contexto autorizado: nunca aceptar sede ni responsable del cliente ======
const contextoSucursal = async (req, res, next) => {
  try {
    const sede = req.user?.sucursalOperativaRef;
    if (!esId(sede)) throw fallo(403, 'SEDE_NO_AUTORIZADA', 'No se pudo identificar la sede operativa');
    const [origen, destino, operador] = await Promise.all([
      Sucursal.findOne({ _id: sede, estado: 'ACTIVA' }).select('_id codigo nombre nombreCorto esPrincipal').lean(),
      Sucursal.findOne({ esPrincipal: true, estado: 'ACTIVA' }).select('_id codigo nombre nombreCorto').lean(),
      RecHumano.findOne({ codRecHumano: req.user.uid, 'datosLogueo.estado': true }).select('nombreRecHumano apePatRecHumano apeMatRecHumano').lean(),
    ]);
    if (!origen) throw fallo(403, 'SEDE_NO_AUTORIZADA', 'Sucursal no autorizada o inactiva');
    if (origen.esPrincipal) throw fallo(403, 'ORIGEN_NO_PERMITIDO', 'El envío a Central solo se prepara desde una sucursal no principal');
    if (!destino || id(destino) === id(origen)) throw fallo(409, 'CENTRAL_NO_CONFIGURADA', 'No existe una sede principal activa de destino');
    const nombreCompleto = operador && nombre(operador.nombreRecHumano, operador.apePatRecHumano, operador.apeMatRecHumano);
    if (!nombreCompleto) throw fallo(403, 'RESPONSABLE_NO_IDENTIFICADO', 'No se pudo identificar al responsable autenticado');
    const sedeDTO = s => ({ _id: id(s), codigo: s.codigo, nombre: s.nombreCorto || s.nombre });
    req.contextoEnvioSucursal = { sucursal: sedeDTO(origen), destino: sedeDTO(destino), responsable: { nombreCompleto } };
    next();
  } catch (e) { responderError(res, e); }
};

const responderError = (res, e) => {
  if (e?.code === 11000 && (e.keyPattern?.['items.claveItem'] || /exclusividad_recipiente_envio_(activo|ciclo)/.test(e.message || ''))) return res.status(409).json({ ok: false, codigo: 'RECIPIENTE_RESERVADO', msg: 'Uno o más recipientes ya están reservados en otro envío. Actualice la bandeja y revise su selección.' });
  if (e?.code === 11000 && (e.keyPattern?.codigoEnvio || /codigo_envio_sucursal_unico/.test(e.message || ''))) return res.status(409).json({ ok: false, codigo: 'CODIGO_ENVIO_DUPLICADO', msg: 'Conflicto de código de envío. Revise el correlativo antes de reintentar.' });
  if (e.status) return res.status(e.status).json({ ok: false, codigo: e.codigo, msg: e.message });
  console.error('Envío de muestras sucursal:', e.message);
  return res.status(500).json({ ok: false, msg: 'No se pudo completar la operación de envío de muestras' });
};

// ====== Rango civil inclusivo de Peru; fecha de recepcion o toma segun origen ======
const dia = (valor, campo) => {
  if (valor == null || valor === '') return null;
  if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) throw fallo(400, 'FECHA_INVALIDA', `${campo}: fecha inválida`);
  const utc = new Date(`${valor}T00:00:00Z`);
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== valor || utc.getUTCFullYear() < 2000) throw fallo(400, 'FECHA_INVALIDA', `${campo}: fecha inválida`);
  return new Date(`${valor}T00:00:00-05:00`);
};
const leerFiltros = q => {
  const origen = q.origen || 'TODOS';
  const estado = q.estado || 'TODOS';
  if (!['TODOS', 'ASOCIADO', 'DIRECTO'].includes(origen) || !['TODOS', 'DISPONIBLE', 'RESERVADO', 'PREPARADO', 'BLOQUEADO'].includes(estado)) throw fallo(400, 'FILTRO_INVALIDO', 'Filtro de origen o disponibilidad inválido');
  if (q.search != null && (typeof q.search !== 'string' || q.search.length > 120)) throw fallo(400, 'FILTRO_INVALIDO', 'Búsqueda inválida');
  if (q.sucursalId != null || q.sucursalOrigenId != null) throw fallo(400, 'SEDE_NO_ADMITIDA', 'La sede se obtiene exclusivamente de la sesión');
  const desde = dia(q.desde, 'Desde');
  const hasta = dia(q.hasta, 'Hasta');
  if (desde && hasta && desde > hasta) throw fallo(400, 'FECHA_INVALIDA', 'Desde no puede ser posterior a Hasta');
  const rango = {};
  if (desde) rango.$gte = desde;
  if (hasta) rango.$lt = new Date(hasta.getTime() + 86400000);
  return { origen, estado, search: normalizar(q.search), rango: Object.keys(rango).length ? rango : null };
};

const version = doc => Number.isInteger(doc.__v) ? doc.__v : null;
const pacienteAsociado = p => ({ clave: p?.clave || '', pacienteId: p?.pacienteId ? id(p.pacienteId) : null, nombre: nombre(p?.nombres, p?.apePat, p?.apeMat) || texto(p?.nombre), documento: texto(p?.nroDoc) });
// ====== Servicios de la atención, sin atribuirlos a un tubo administrativo ======
const serviciosAsociado = p => (p?.servicios || []).map(s => ({ codigo: texto(s.codServicio), nombre: texto(s.nombreServicio), cantidad: null }));
const serviciosDirecto = m => [...new Map((m.coberturas || []).map(c => [id(c.servicioId) || texto(c.codServicio), { codigo: texto(c.codServicio), nombre: texto(c.nombreServicio), cantidad: null }])).values()];
const recipienteAsociado = r => ({ tuboEnvaseId: id(r.tuboEnvaseId), codigo: texto(r.tuboEnvaseCodigo), nombre: texto(r.tuboEnvaseNombre), color: texto(r.color), cantidad: Number.isSafeInteger(r.cantidadDeclarada) && r.cantidadDeclarada > 0 ? r.cantidadDeclarada : 0, codigoEtiqueta: texto(r.codigoEtiqueta) });

// ====== Una fila administrativa conserva su cantidad completa, no sus servicios ======
const filasAsociados = (recepciones, sede) => recepciones.flatMap(rec => {
  const pacientes = new Map((rec.pacientes || []).map(p => [p.clave, p]));
  return (rec.recipientes || []).map(r => {
    const paciente = pacienteAsociado(pacientes.get(r.clavePaciente));
    const recipiente = recipienteAsociado(r);
    let disp = disponible();
    if (rec.estado !== 'DISPONIBLE_PARA_ENVIO' && !(rec.estado === 'EN_PREPARACION' && rec.enviosPreparados?.length)) disp = disponible('RECEPCION_NO_DISPONIBLE', 'La recepción no se encuentra disponible para envío');
    else if (!esId(r._id) || !esId(rec._id) || version(rec) === null || !paciente.clave || !paciente.nombre || !esId(r.tuboEnvaseId) || !recipiente.nombre || !recipiente.cantidad || recipiente.cantidad > 100) disp = disponible('IDENTIFICACION_INCOMPLETA', 'Recipiente, paciente, cantidad o versión sin identificación suficiente');
    return {
      claveItem: `ASOCIADO:${id(rec)}:${id(r)}`, origen: 'ASOCIADO', sucursalOrigenId: sede,
      referencia: { recepcionSucursalId: id(rec), recipienteId: id(r), codigo: rec.codigoRecepcion, versionOrigen: version(rec) },
      procedenciaNombre: texto(rec.asociadoNombre), paciente, recipiente,
      servicios: serviciosAsociado(pacientes.get(r.clavePaciente)),
      fechaToma: fecha(r.fechaToma), fechaOrigen: fecha(rec.recepcionSucursal?.fechaHora), estadoOrigen: rec.estado, disponibilidad: disp,
    };
  });
});

const clavePlan = m => `${id(m.solicitudAtencionId)}:${m.claveMuestraPlan}`;
const ultimosIntentos = intentos => {
  const ultimos = new Map();
  for (const m of intentos) {
    const k = clavePlan(m);
    const anterior = ultimos.get(k);
    if (!anterior || m.numeroIntento > anterior.numeroIntento || (m.numeroIntento === anterior.numeroIntento && (m.createdAt?.getTime?.() || 0) > (anterior.createdAt?.getTime?.() || 0))) ultimos.set(k, m);
  }
  return ultimos;
};

// ====== Solo la toma vigente de esta sede y de una solicitud particular de la misma sede ======
const filasDirectos = (muestras, solicitudes, intentos, usados, sede) => {
  const porSolicitud = new Map(solicitudes.map(s => [id(s), s]));
  const vigentes = ultimosIntentos(intentos);
  return muestras.flatMap(m => {
    const s = porSolicitud.get(id(m.solicitudAtencionId));
    if (!s || id(s.sucursalId) !== sede || id(m.sucursalId) !== sede || s.origenAtencion !== 'PARTICULAR') return [];
    const paciente = { pacienteId: s.clienteId ? id(s.clienteId) : null, nombre: nombre(s.nombreCliente, s.apePatCliente, s.apeMatCliente), documento: texto(s.nroDoc) };
    const recipiente = { tuboEnvaseId: id(m.tuboEnvaseId), codigo: texto(m.tuboEnvase?.codTuboEnvase), nombre: texto(m.tuboEnvase?.nombreTuboEnvase), color: texto(m.tuboEnvase?.color), cantidad: 1, codigoEtiqueta: texto(m.codigoEtiqueta) };
    let disp = disponible();
    if (s.estado === 'ANULADO') disp = disponible('SOLICITUD_ANULADA', 'Solicitud anulada');
    else if (!m.claveMuestraPlan || id(vigentes.get(clavePlan(m))) !== id(m)) disp = disponible('INTENTO_NO_VIGENTE', 'La muestra no es el último intento vigente');
    else if (!['RECOLECTADA', 'RECEPCIONADA'].includes(m.estadoMuestra)) disp = disponible('ESTADO_NO_TRANSPORTABLE', 'Solo muestras recolectadas o recepcionadas en sucursal');
    else if (usados.has(id(m))) disp = disponible('VINCULADA_A_CENTRAL', 'La muestra ya está vinculada a una remisión de Central');
    else if (!recipiente.codigoEtiqueta || !recipiente.nombre || !esId(m.tuboEnvaseId) || !paciente.nombre || !fecha(m.fechaRecoleccion) || version(m) === null) disp = disponible('IDENTIFICACION_INCOMPLETA', 'Falta etiqueta, recipiente, fecha de toma, paciente o versión');
    return [{ claveItem: `DIRECTO:${id(m)}`, origen: 'DIRECTO', sucursalOrigenId: sede,
      referencia: { muestraLaboratorioId: id(m), solicitudAtencionId: id(s), codigo: texto(m.codigoLaboratorio) || texto(m.codSolicitud) || texto(m.codMuestra), versionOrigen: version(m) },
      procedenciaNombre: 'Paciente directo', paciente, recipiente, servicios: serviciosDirecto(m), fechaToma: fecha(m.fechaRecoleccion), fechaOrigen: fecha(m.fechaRecoleccion), estadoOrigen: m.estadoMuestra, disponibilidad: disp }];
  });
};

const limite = (docs, etiqueta) => {
  if (docs.length > MAX_DOCUMENTOS) throw fallo(422, 'RANGO_AMPLIO', `Hay demasiados registros de ${etiqueta}; acote las fechas o el origen`);
  return docs;
};

const leerAsociados = async (sede, filtros, ids = null, session = null) => {
  const query = { sucursalReceptoraId: sede };
  if (ids) query._id = { $in: ids };
  if (filtros.rango) query['recepcionSucursal.fechaHora'] = filtros.rango;
  const docs = limite(await RecepcionSucursal.find(query).select('codigoRecepcion asociadoNombre estado enviosPreparados pacientes.clave pacientes.pacienteId pacientes.nombre pacientes.nombres pacientes.apePat pacientes.apeMat pacientes.nroDoc pacientes.servicios.codServicio pacientes.servicios.nombreServicio recipientes recepcionSucursal.fechaHora __v').sort({ 'recepcionSucursal.fechaHora': -1, _id: -1 }).limit(MAX_DOCUMENTOS + 1).session(session).lean(), 'asociados');
  return filasAsociados(docs, sede);
};
const leerDirectos = async (sede, filtros, ids = null) => {
  // ====== ObjectId explicito y esquema con sucursalId: sin fallback a sede de sesion ======
  const query = { sucursalId: sede };
  if (ids) query._id = { $in: ids };
  if (filtros.rango) query.fechaRecoleccion = filtros.rango;
  const docs = limite(await MuestraLaboratorio.find(query).select('sucursalId solicitudAtencionId codSolicitud codigoLaboratorio codMuestra codigoEtiqueta claveMuestraPlan numeroIntento estadoMuestra fechaRecoleccion tuboEnvaseId tuboEnvase coberturas.servicioId coberturas.codServicio coberturas.nombreServicio __v').sort({ fechaRecoleccion: -1, _id: -1 }).limit(MAX_DOCUMENTOS + 1).lean(), 'muestras directas');
  if (!docs.length) return [];
  const idsSolicitudes = [...new Set(docs.map(m => id(m.solicitudAtencionId)).filter(esId))];
  const solicitudes = await SolicitudAtencion.find({ _id: { $in: idsSolicitudes }, sucursalId: sede, origenAtencion: 'PARTICULAR' }).select('sucursalId origenAtencion estado clienteId nombreCliente apePatCliente apeMatCliente nroDoc').lean();
  const autorizadas = new Set(solicitudes.map(id));
  const muestras = docs.filter(m => autorizadas.has(id(m.solicitudAtencionId)));
  if (!muestras.length) return [];
  const [intentos, remisiones] = await Promise.all([
    // ====== No filtrar por estado o fecha: un reintento posterior invalida el anterior ======
    MuestraLaboratorio.find({ solicitudAtencionId: { $in: solicitudes.map(s => s._id) } }).select('solicitudAtencionId claveMuestraPlan numeroIntento createdAt estadoMuestra').lean(),
    RecepcionMuestras.find({ 'remisiones.lineas.muestraLaboratorioId': { $in: muestras.map(m => m._id) } }).select('remisiones.lineas.muestraLaboratorioId').lean(),
  ]);
  const usados = new Set(remisiones.flatMap(e => (e.remisiones || []).flatMap(r => (r.lineas || []).map(l => id(l.muestraLaboratorioId)))));
  return filasDirectos(muestras, solicitudes, intentos, usados, sede);
};

// ====== Bandeja de lectura con disponibilidad logística ======
const bandeja = async (req, res) => {
  try {
    const filtros = leerFiltros(req.query || {});
    const contexto = req.contextoEnvioSucursal;
    const sede = contexto.sucursal._id;
    // ====== Cast explicito; las consultas nunca deben perder el filtro de sede ======
    if (!mongoose.Types.ObjectId.isValid(sede) || !MuestraLaboratorio.schema.path('sucursalId') || !SolicitudAtencion.schema.path('sucursalId')) throw fallo(503, 'ESQUEMA_SEDE_PENDIENTE', 'Actualice los modelos de sede antes de consultar la bandeja');
    const grupos = await Promise.all([
      filtros.origen === 'DIRECTO' ? [] : leerAsociados(sede, filtros),
      filtros.origen === 'ASOCIADO' ? [] : leerDirectos(sede, filtros),
    ]);
    const filasOrigen = grupos.flat();
    if (filasOrigen.length > MAX_FILAS) throw fallo(422, 'RANGO_AMPLIO', 'Demasiados recipientes; acote la búsqueda, fechas u origen');
    const filasConReserva = await incorporarReservas(filasOrigen, sede);
    const filas = filasConReserva.filter(i => {
      if (filtros.estado === 'DISPONIBLE' && !i.disponibilidad.elegible || filtros.estado === 'RESERVADO' && i.reserva?.estado !== 'BORRADOR' || filtros.estado === 'PREPARADO' && i.reserva?.estado !== 'PREPARADO' || filtros.estado === 'BLOQUEADO' && (i.disponibilidadOrigen || i.disponibilidad).elegible) return false;
      return !filtros.search || [i.referencia.codigo, i.paciente.nombre, i.paciente.documento, i.recipiente.nombre, i.recipiente.codigoEtiqueta, i.procedenciaNombre].some(v => normalizar(v).includes(filtros.search));
    }).sort((a, b) => (b.fechaOrigen || '').localeCompare(a.fechaOrigen || '') || a.claveItem.localeCompare(b.claveItem));
    if (filas.length > MAX_FILAS) throw fallo(422, 'RANGO_AMPLIO', 'Demasiados recipientes; acote la búsqueda, fechas u origen');
    // ====== No exponer filas ambiguas con claves repetidas ======
    if (new Set(filas.map(f => f.claveItem)).size !== filas.length) throw fallo(409, 'IDENTIDAD_DUPLICADA', 'Existen filas con identidad repetida; revise las recepciones de origen');
    return res.json({ ok: true, ...contexto, items: filas, total: filas.length, alcance: 'LECTURA_PRELIMINAR' });
  } catch (e) { responderError(res, e); }
};

module.exports = { contextoSucursal, bandeja };

// ====== Reservas logísticas sin alterar estados de origen ======
const EnvioMuestrasSucursal = require('../../models/Gestion/EnvioMuestrasSucursal');
const Correlativo = require('../../models/Gestion/EnvioMuestrasSucursalCorrelativo');
const ESTADOS_RESERVA = ['BORRADOR', 'PREPARADO', 'DESPACHADO'];
// ====== Comprobar índices reales en cada operación, sin caché permanente ======
const asegurarIndiceReserva = async () => {
  try {
    await EnvioMuestrasSucursal.asegurarIndices();
    try { await Correlativo.createCollection(); } catch (e) { if (e.code !== 48) throw e; }
  } catch (e) {
    console.error('Índice de exclusividad de envíos:', e.message);
    throw fallo(503, 'INDICE_RESERVA_NO_DISPONIBLE', 'No se pudo garantizar la exclusividad de recipientes. Revise duplicados e índices de la colección de envíos.');
  }
};
const validarIndiceReserva = async (req, res, next) => {
  try { await asegurarIndiceReserva(); next(); } catch (e) { responderError(res, e); }
};
const incorporarReservas = async (filas, sede) => {
  if (!filas.length) return filas;
  const docs = await EnvioMuestrasSucursal.find({ sucursalId: sede, estado: { $in: ESTADOS_RESERVA }, 'items.claveItem': { $in: filas.map(i => i.claveItem) } }).select('estado codigoEnvio items.claveItem').lean();
  const reservas = new Map(docs.flatMap(d => d.items.map(i => [i.claveItem, { envioId: id(d), estado: d.estado, codigoEnvio: d.codigoEnvio || null }])));
  return filas.map(i => {
    const reserva = reservas.get(i.claveItem);
    return reserva ? { ...i, disponibilidadOrigen: i.disponibilidad, reserva, disponibilidad: disponible('RESERVADO_ENVIO', reserva.estado === 'BORRADOR' ? 'Recipiente reservado en un borrador guardado' : 'Recipiente reservado en un envío registrado') } : i;
  });
};
const scopeEditable = req => ({ sucursalId: req.contextoEnvioSucursal.sucursal._id, estado: { $in: ['BORRADOR', 'PREPARADO'] }, destinoSucursalId: req.contextoEnvioSucursal.destino._id });
const validarItems = items => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 300) throw fallo(400, 'ITEMS_INVALIDOS', 'Seleccione entre 1 y 300 filas');
  const claves = new Set();
  return items.map(i => {
    if (typeof i?.claveItem !== 'string' || !/^(ASOCIADO:[a-f0-9]{24}:[a-f0-9]{24}|DIRECTO:[a-f0-9]{24})$/.test(i.claveItem) || !Number.isSafeInteger(i.versionOrigen) || i.versionOrigen < 0 || claves.has(i.claveItem)) throw fallo(400, 'ITEMS_INVALIDOS', 'Identidad o versión de recipiente inválida o duplicada');
    claves.add(i.claveItem); return { claveItem: i.claveItem, versionOrigen: i.versionOrigen };
  });
};
const resolverItems = async (items, sede, session = null) => {
  const idsA = [...new Set(items.filter(i => i.claveItem.startsWith('ASOCIADO:')).map(i => i.claveItem.split(':')[1]))];
  const idsD = items.filter(i => i.claveItem.startsWith('DIRECTO:')).map(i => i.claveItem.split(':')[1]);
  const a = idsA.length ? await leerAsociados(sede, {}, idsA, session) : [];
  const d = idsD.length ? await leerDirectos(sede, {}, idsD) : [];
  const porClave = new Map([...a, ...d].map(i => [i.claveItem, i]));
  return items.map(ref => {
    const fila = porClave.get(ref.claveItem);
    const vigente = !!fila && fila.disponibilidad.elegible && fila.referencia.versionOrigen === ref.versionOrigen;
    return { ref, fila: fila || null, vigente };
  });
};
const validarDatosBorrador = async (req, borradorId = null, session = null) => {
  const b = req.body || {};
  const items = validarItems(b.items);
  const acond = b.acondicionamiento;
  const control = b.control;
  if (!['CONTENEDOR_TERMICO','NEVERA_PORTATIL','OTRO'].includes(acond?.embalaje) || typeof acond.precinto !== 'string' || acond.precinto.length > 120 || typeof acond.observaciones !== 'string' || acond.observaciones.length > 2000 || !control || ['recuento','etiquetas','embalaje','incidencias'].some(k => typeof control[k] !== 'boolean')) throw fallo(400, 'DATOS_INVALIDOS', 'Revise los datos de acondicionamiento y control');
  const actuales = await resolverItems(items, req.contextoEnvioSucursal.sucursal._id, session);
  if (actuales.some(x => !x.vigente)) throw fallo(409, 'ORIGEN_DESACTUALIZADO', 'Uno o más recipientes cambiaron o no están disponibles. Actualice la bandeja y revise la selección.');
  const sede = req.contextoEnvioSucursal.sucursal._id;
  const filtroReserva = { sucursalId: sede, estado: { $in: ESTADOS_RESERVA }, 'items.claveItem': { $in: items.map(i => i.claveItem) } };
  if (borradorId) filtroReserva._id = { $ne: borradorId };
  if (await EnvioMuestrasSucursal.exists(filtroReserva).session(session)) throw fallo(409, 'RECIPIENTE_RESERVADO', 'Uno o más recipientes ya están reservados en otro envío. Actualice la bandeja y revise su selección.');
  return { items: actuales.map(x => ({ ...x.ref, cantidad: x.fila.recipiente.cantidad })), acondicionamiento: { embalaje: acond.embalaje, precinto: acond.precinto.trim(), observaciones: acond.observaciones.trim() }, control: { recuento: control.recuento, etiquetas: control.etiquetas, embalaje: control.embalaje, incidencias: control.incidencias }, actualizadoPor: req.user.uid, usuarioActualizacion: req.user.nombreUsuario };
};
// ====== Nombre histórico del registrador, con consulta de legado sin inventar datos ======
const nombresLegados = async docs => {
  const codigos = [...new Set(docs.filter(d => !texto(d.nombreRegistrador)).map(d => d.registradoPor).filter(Boolean))];
  if (!codigos.length) return new Map();
  try {
    const personas = await RecHumano.find({ codRecHumano: { $in: codigos } }).select('codRecHumano nombreRecHumano apePatRecHumano apeMatRecHumano').lean();
    return new Map(personas.map(p => [p.codRecHumano, nombre(p.nombreRecHumano, p.apePatRecHumano, p.apeMatRecHumano)]));
  } catch (e) { console.warn('Nombre histórico no disponible:', e.message); return new Map(); }
};
const dtoBorrador = (d, nombres = new Map()) => ({
  codigoEnvio: d.codigoEnvio || null, preparacion: d.preparacion || null,
  ultimaModificacionPreparacion: d.historialPreparacion?.length ? (() => { const a = d.historialPreparacion[d.historialPreparacion.length - 1]; return { fecha: a.fecha, nombreCompleto: a.nombreCompleto }; })() : null,
  _id: id(d), version: d.__v, estado: d.estado, createdAt: d.createdAt, updatedAt: d.updatedAt,
  registradoPor: d.usuarioRegistro, codigoRegistrador: d.registradoPor,
  nombreRegistrador: texto(d.nombreRegistrador) || nombres.get(d.registradoPor) || '',
  acondicionamiento: d.acondicionamiento, control: d.control, totalFilas: d.items.length,
  totalUnidades: d.items.every(i => Number.isSafeInteger(i.cantidad) && i.cantidad > 0) ? d.items.reduce((n, i) => n + i.cantidad, 0) : null,
  anulacion: d.anulacion || null,
});
// ====== El flujo nuevo no crea borradores; los históricos se pueden recuperar ======
const crearBorrador = (req,res) => responderError(res, fallo(410, 'FLUJO_ACTUALIZADO', 'Utilice Registrar preparación.'));
const actualizarBorrador = (req,res) => responderError(res, fallo(410, 'FLUJO_ACTUALIZADO', 'Utilice Registrar o Modificar preparación.'));
const listarBorradores = async (req,res) => {
  try {
    const docs = await EnvioMuestrasSucursal.find({ sucursalId: req.contextoEnvioSucursal.sucursal._id, estado: { $in: ['BORRADOR', 'PREPARADO', 'ANULADO'] } }).sort({ updatedAt: -1, _id: -1 }).limit(100).lean();
    const nombres = await nombresLegados(docs);
    res.json({ ok: true, borradores: docs.map(d => dtoBorrador(d, nombres)) });
  } catch(e) { responderError(res,e); }
};
const obtenerBorrador = async (req,res) => {
  try {
    if (!esId(req.params.id)) throw fallo(400,'ID_INVALIDO','Identificador inválido');
    const d = await EnvioMuestrasSucursal.findOne({ sucursalId: req.contextoEnvioSucursal.sucursal._id, estado: { $in: ['BORRADOR', 'PREPARADO'] }, _id: req.params.id, destinoSucursalId: req.contextoEnvioSucursal.destino._id }).lean();
    if (!d) throw fallo(404,'BORRADOR_NO_ENCONTRADO','Borrador no disponible en esta sucursal');
    const actuales = await resolverItems(d.items, req.contextoEnvioSucursal.sucursal._id);
    res.json({ ok: true, borrador: dtoBorrador(d, await nombresLegados([d])), items: actuales.filter(x => x.vigente).map(x => ({ ...x.fila, disponibilidadOrigen: x.fila.disponibilidad, reserva: { envioId: id(d), estado: d.estado, codigoEnvio: d.codigoEnvio || null } })), omitidos: actuales.filter(x => !x.vigente).map(x => x.ref.claveItem) });
  } catch(e) { responderError(res,e); }
};
// ====== Mantener los bloqueos de recepción de todos los envíos, no solo el actual ======
const idsRecepciones = items => new Set(items.filter(i => i.claveItem.startsWith('ASOCIADO:')).map(i => i.claveItem.split(':')[1]));
const liberarRecepciones = async (anterior, nuevasIds, session) => {
  if (anterior.estado !== 'PREPARADO') return;
  for (const recepcionId of idsRecepciones(anterior.items)) {
    if (nuevasIds.has(recepcionId)) continue;
    const filtro = { _id: recepcionId, sucursalReceptoraId: anterior.sucursalId, estado: 'EN_PREPARACION', enviosPreparados: anterior._id };
    const r = await RecepcionSucursal.updateOne(filtro, { $pull: { enviosPreparados: anterior._id } }, { session });
    if (r.matchedCount !== 1) throw fallo(409, 'BLOQUEO_ORIGEN_INCONSISTENTE', 'No se pudo liberar una recepción de origen. Revise su estado antes de continuar.');
    await RecepcionSucursal.updateOne({ _id: recepcionId, sucursalReceptoraId: anterior.sucursalId, estado: 'EN_PREPARACION', enviosPreparados: { $size: 0 } }, { $set: { estado: 'DISPONIBLE_PARA_ENVIO' } }, { session });
  }
};
const opcionesTransaccion = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };
const actor = req => ({ fecha: new Date(), responsableId: req.user.uid, usuario: req.user.nombreUsuario, nombreCompleto: req.contextoEnvioSucursal.responsable.nombreCompleto });
const anularBorrador = async (req,res) => {
  let session;
  try {
    const motivo = texto(req.body?.motivo);
    if (!esId(req.params.id) || !Number.isSafeInteger(req.body?.version) || req.body.version < 0 || motivo.length < 8 || motivo.length > 500) throw fallo(400, 'ANULACION_INVALIDA', 'Indique versión y motivo de anulación de 8 a 500 caracteres');
    session = await mongoose.startSession();
    let doc;
    await session.withTransaction(async () => {
      const filtro = { ...scopeEditable(req), _id: req.params.id, __v: req.body.version };
      const anterior = await EnvioMuestrasSucursal.findOne(filtro).session(session).lean();
      if (!anterior) throw fallo(409, 'ENVIO_NO_EDITABLE', 'El envío cambió, está anulado o ya fue despachado. Vuelva a abrirlo.');
      await liberarRecepciones(anterior, new Set(), session);
      doc = await EnvioMuestrasSucursal.findOneAndUpdate(filtro, { $set: { estado: 'ANULADO', anulacion: { ...actor(req), motivo }, actualizadoPor: req.user.uid, usuarioActualizacion: req.user.nombreUsuario }, $inc: { __v: 1 } }, { new: true, runValidators: true, session });
      if (!doc) throw fallo(409, 'ENVIO_DESACTUALIZADO', 'El envío cambió durante la anulación.');
    }, opcionesTransaccion);
    res.json({ ok: true, borrador: dtoBorrador(doc, await nombresLegados([doc])) });
  } catch(e) { responderError(res,e); }
  finally { if (session) await session.endSession(); }
};
Object.assign(module.exports, { crearBorrador, actualizarBorrador, listarBorradores, obtenerBorrador, anularBorrador, validarIndiceReserva });

// ====== Registrar o modificar preparación sin confirmar salida física ======
const registrarEnvio = async (req, res) => {
  let session;
  try {
    const b = req.body || {};
    const items = validarItems(b.items);
    if (items.some(i => i.claveItem.startsWith('DIRECTO:'))) throw fallo(409, 'CIRCUITO_DIRECTO_PENDIENTE', 'El registro de envíos con muestras directas se habilitará al completar su circuito por sucursal.');
    const existente = b.borradorId != null;
    if (existente && (!esId(b.borradorId) || !Number.isSafeInteger(b.version) || b.version < 0)) throw fallo(400, 'VERSION_INVALIDA', 'Identificador o versión inválida');
    const ctx = req.contextoEnvioSucursal;
    const sede = ctx.sucursal._id;
    const codigoSede = String(ctx.sucursal.codigo || '').trim().toUpperCase();
    if (!/^LF[1-9]\d*$/.test(codigoSede)) throw fallo(422, 'CODIGO_SEDE_INVALIDO', 'La sede no tiene código válido para emitir envíos.');
    const envioId = existente ? new mongoose.Types.ObjectId(b.borradorId) : new mongoose.Types.ObjectId();
    session = await mongoose.startSession();
    let resultado;
    await session.withTransaction(async () => {
      const filtro = { ...scopeEditable(req), _id: envioId, __v: b.version };
      const anterior = existente ? await EnvioMuestrasSucursal.findOne(filtro).session(session).lean() : null;
      if (existente && !anterior) throw fallo(409, 'ENVIO_NO_EDITABLE', 'El envío cambió, está anulado o ya fue despachado. Vuelva a abrirlo.');
      const datos = await validarDatosBorrador(req, existente ? envioId : null, session);
      const actuales = await resolverItems(items, sede, session);
      if (actuales.some(x => !x.vigente)) throw fallo(409, 'ORIGEN_DESACTUALIZADO', 'Revise los recipientes de origen antes de registrar.');
      // ====== Bloquear el origen administrativo sin impedir otros recipientes de la recepción ======
      const recepciones = new Map();
      for (const x of actuales) recepciones.set(x.fila.referencia.recepcionSucursalId, x.ref.versionOrigen);
      for (const [recepcionId, versionOrigen] of recepciones) {
        const lock = await RecepcionSucursal.updateOne({ _id: recepcionId, sucursalReceptoraId: sede, __v: versionOrigen, $or: [{ estado: 'DISPONIBLE_PARA_ENVIO' }, { estado: 'EN_PREPARACION', 'enviosPreparados.0': { $exists: true } }] }, { $set: { estado: 'EN_PREPARACION' }, $addToSet: { enviosPreparados: envioId } }, { session, runValidators: true });
        if (lock.matchedCount !== 1) throw fallo(409, 'ORIGEN_DESACTUALIZADO', 'La recepción cambió antes de registrar. Actualice la bandeja.');
      }
      if (anterior) await liberarRecepciones(anterior, new Set(recepciones.keys()), session);
      const ahora = new Date();
      let codigoEnvio = anterior?.codigoEnvio;
      if (anterior?.estado === 'PREPARADO' && !codigoEnvio) throw fallo(409, 'CODIGO_ENVIO_INCONSISTENTE', 'El envío preparado no tiene código oficial. Revise el documento.');
      if (!codigoEnvio) {
        const anio = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Lima', year: 'numeric' }).format(ahora)) - 2000;
        const prefijo = `ENV-${codigoSede}-${anio}`;
        const correlativo = await Correlativo.findOneAndUpdate({ _id: prefijo }, { $inc: { secuencia: 1 } }, { upsert: true, new: true, session });
        codigoEnvio = `${prefijo}-${correlativo.secuencia}`;
      }
      // ====== Los controles de salida se validarán de nuevo al confirmar la salida ======
      const clavesPrevias = anterior?.items.map(i => `${i.claveItem}:${i.versionOrigen}`).sort() || [];
      const clavesNuevas = datos.items.map(i => `${i.claveItem}:${i.versionOrigen}`).sort();
      const cambioContenido = JSON.stringify(clavesPrevias) !== JSON.stringify(clavesNuevas) || !anterior || ['embalaje','precinto','observaciones'].some(k => (anterior.acondicionamiento?.[k] || '') !== datos.acondicionamiento[k]);
      if (cambioContenido) datos.control = { recuento: false, etiquetas: false, embalaje: false, incidencias: false };
      const datosPreparados = { ...datos, estado: 'PREPARADO', codigoEnvio, preparacion: anterior?.preparacion || actor(req), itemsPreparados: actuales.map(x => ({ ...x.fila, estadoOrigen: 'EN_PREPARACION', disponibilidadOrigen: x.fila.disponibilidad, reserva: { envioId: id(envioId), estado: 'PREPARADO', codigoEnvio }, disponibilidad: disponible('RESERVADO_ENVIO', 'Envío preparado') })) };
      let doc;
      if (existente) {
        const update = { $set: datosPreparados, $inc: { __v: 1 } };
        if (anterior.estado === 'PREPARADO') update.$push = { historialPreparacion: { ...actor(req), versionAnterior: anterior.__v, itemsAnteriores: anterior.items, acondicionamientoAnterior: anterior.acondicionamiento, controlAnterior: anterior.control } };
        doc = await EnvioMuestrasSucursal.findOneAndUpdate(filtro, update, { new: true, runValidators: true, session });
      } else [doc] = await EnvioMuestrasSucursal.create([{ ...datosPreparados, _id: envioId, sucursalId: sede, destinoSucursalId: ctx.destino._id, registradoPor: req.user.uid, usuarioRegistro: req.user.nombreUsuario, nombreRegistrador: ctx.responsable.nombreCompleto }], { session });
      if (!doc) throw fallo(409, 'ENVIO_DESACTUALIZADO', 'El envío cambió durante el registro.');
      resultado = { doc, items: datosPreparados.itemsPreparados };
    }, opcionesTransaccion);
    res.status(existente ? 200 : 201).json({ ok: true, borrador: dtoBorrador(resultado.doc, await nombresLegados([resultado.doc])), items: resultado.items });
  } catch (e) {
    if (e.code === 20 || e.codeName === 'IllegalOperation') return responderError(res, fallo(503, 'TRANSACCIONES_REQUERIDAS', 'El registro requiere MongoDB replica set o clúster con transacciones. No se registró la preparación.'));
    if (e.code === 11000 && e.keyPattern?._id && !e.keyPattern?.['items.claveItem']) return responderError(res, fallo(409, 'CONFLICTO_CORRELATIVO', 'Otra operación actualizó el correlativo. Consulte el directorio y vuelva a intentar.'));
    responderError(res, e);
  } finally { if (session) await session.endSession(); }
};
module.exports.registrarEnvio = registrarEnvio;
