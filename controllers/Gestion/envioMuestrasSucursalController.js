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
  if (!['TODOS', 'ASOCIADO', 'DIRECTO'].includes(origen) || !['TODOS', 'DISPONIBLE', 'BLOQUEADO'].includes(estado)) throw fallo(400, 'FILTRO_INVALIDO', 'Filtro de origen o disponibilidad inválido');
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
    if (rec.estado !== 'DISPONIBLE_PARA_ENVIO') disp = disponible('RECEPCION_NO_DISPONIBLE', 'La recepción no se encuentra disponible para envío');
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

const leerAsociados = async (sede, filtros, ids = null) => {
  const query = { sucursalReceptoraId: sede };
  if (ids) query._id = { $in: ids };
  if (filtros.rango) query['recepcionSucursal.fechaHora'] = filtros.rango;
  const docs = limite(await RecepcionSucursal.find(query).select('codigoRecepcion asociadoNombre estado pacientes.clave pacientes.pacienteId pacientes.nombre pacientes.nombres pacientes.apePat pacientes.apeMat pacientes.nroDoc pacientes.servicios.codServicio pacientes.servicios.nombreServicio recipientes recepcionSucursal.fechaHora __v').sort({ 'recepcionSucursal.fechaHora': -1, _id: -1 }).limit(MAX_DOCUMENTOS + 1).lean(), 'asociados');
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

// ====== Bandeja exclusivamente de lectura; la disponibilidad no constituye reserva ======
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
    const filas = grupos.flat().filter(i => {
      if (filtros.estado === 'DISPONIBLE' && !i.disponibilidad.elegible || filtros.estado === 'BLOQUEADO' && i.disponibilidad.elegible) return false;
      return !filtros.search || [i.referencia.codigo, i.paciente.nombre, i.paciente.documento, i.recipiente.nombre, i.recipiente.codigoEtiqueta, i.procedenciaNombre].some(v => normalizar(v).includes(filtros.search));
    }).sort((a, b) => (b.fechaOrigen || '').localeCompare(a.fechaOrigen || '') || a.claveItem.localeCompare(b.claveItem));
    if (filas.length > MAX_FILAS) throw fallo(422, 'RANGO_AMPLIO', 'Demasiados recipientes; acote la búsqueda, fechas u origen');
    // ====== No exponer filas ambiguas con claves repetidas ======
    if (new Set(filas.map(f => f.claveItem)).size !== filas.length) throw fallo(409, 'IDENTIDAD_DUPLICADA', 'Existen filas con identidad repetida; revise las recepciones de origen');
    return res.json({ ok: true, ...contexto, items: filas, total: filas.length, alcance: 'LECTURA_PRELIMINAR' });
  } catch (e) { responderError(res, e); }
};

module.exports = { contextoSucursal, bandeja };

// ====== Persistir borradores sin alterar los documentos de origen ======
const EnvioMuestrasSucursal = require('../../models/Gestion/EnvioMuestrasSucursal');
const scopeBorrador = req => ({ sucursalId: req.contextoEnvioSucursal.sucursal._id, estado: 'BORRADOR' });
const validarItems = items => {
  if (!Array.isArray(items) || items.length < 1 || items.length > 300) throw fallo(400, 'ITEMS_INVALIDOS', 'Seleccione entre 1 y 300 filas');
  const claves = new Set();
  return items.map(i => {
    if (typeof i?.claveItem !== 'string' || !/^(ASOCIADO:[a-f0-9]{24}:[a-f0-9]{24}|DIRECTO:[a-f0-9]{24})$/.test(i.claveItem) || !Number.isSafeInteger(i.versionOrigen) || i.versionOrigen < 0 || claves.has(i.claveItem)) throw fallo(400, 'ITEMS_INVALIDOS', 'Identidad o versión de recipiente inválida o duplicada');
    claves.add(i.claveItem); return { claveItem: i.claveItem, versionOrigen: i.versionOrigen };
  });
};
const resolverItems = async (items, sede) => {
  const idsA = [...new Set(items.filter(i => i.claveItem.startsWith('ASOCIADO:')).map(i => i.claveItem.split(':')[1]))];
  const idsD = items.filter(i => i.claveItem.startsWith('DIRECTO:')).map(i => i.claveItem.split(':')[1]);
  const [a, d] = await Promise.all([idsA.length ? leerAsociados(sede, {}, idsA) : [], idsD.length ? leerDirectos(sede, {}, idsD) : []]);
  const porClave = new Map([...a, ...d].map(i => [i.claveItem, i]));
  return items.map(ref => {
    const fila = porClave.get(ref.claveItem);
    const vigente = !!fila && fila.disponibilidad.elegible && fila.referencia.versionOrigen === ref.versionOrigen;
    return { ref, fila: fila || null, vigente };
  });
};
const validarDatosBorrador = async req => {
  const b = req.body || {};
  const items = validarItems(b.items);
  const acond = b.acondicionamiento;
  const control = b.control;
  if (!['CONTENEDOR_TERMICO','NEVERA_PORTATIL','OTRO'].includes(acond?.embalaje) || typeof acond.precinto !== 'string' || acond.precinto.length > 120 || typeof acond.observaciones !== 'string' || acond.observaciones.length > 2000 || !control || ['recuento','etiquetas','embalaje','incidencias'].some(k => typeof control[k] !== 'boolean')) throw fallo(400, 'DATOS_INVALIDOS', 'Revise los datos de acondicionamiento y control');
  const actuales = await resolverItems(items, req.contextoEnvioSucursal.sucursal._id);
  if (actuales.some(x => !x.vigente)) throw fallo(409, 'ORIGEN_DESACTUALIZADO', 'Uno o más recipientes cambiaron o no están disponibles. Actualice la bandeja y revise la selección.');
  return { items, acondicionamiento: { embalaje: acond.embalaje, precinto: acond.precinto.trim(), observaciones: acond.observaciones.trim() }, control: { recuento: control.recuento, etiquetas: control.etiquetas, embalaje: control.embalaje, incidencias: control.incidencias }, actualizadoPor: req.user.uid, usuarioActualizacion: req.user.nombreUsuario };
};
const dtoBorrador = d => ({ _id: id(d), version: d.__v, estado: d.estado, updatedAt: d.updatedAt, registradoPor: d.usuarioRegistro, acondicionamiento: d.acondicionamiento, control: d.control, totalFilas: d.items.length });
const crearBorrador = async (req,res) => {
  try {
    const datos = await validarDatosBorrador(req);
    const d = await EnvioMuestrasSucursal.create({ ...datos, ...scopeBorrador(req), destinoSucursalId: req.contextoEnvioSucursal.destino._id, registradoPor: req.user.uid, usuarioRegistro: req.user.nombreUsuario });
    res.status(201).json({ ok: true, borrador: dtoBorrador(d) });
  } catch(e) { responderError(res,e); }
};
const actualizarBorrador = async (req,res) => {
  try {
    if (!esId(req.params.id) || !Number.isSafeInteger(req.body?.version) || req.body.version < 0) throw fallo(400,'VERSION_INVALIDA','Identificador o versión inválida');
    const datos = await validarDatosBorrador(req);
    const d = await EnvioMuestrasSucursal.findOneAndUpdate({ ...scopeBorrador(req), _id: req.params.id, __v: req.body.version, destinoSucursalId: req.contextoEnvioSucursal.destino._id }, { $set: datos, $inc: { __v: 1 } }, { new: true, runValidators: true });
    if (!d) throw fallo(409,'BORRADOR_DESACTUALIZADO','El borrador no está disponible o cambió. Vuelva a abrirlo.');
    res.json({ ok: true, borrador: dtoBorrador(d) });
  } catch(e) { responderError(res,e); }
};
const listarBorradores = async (req,res) => {
  try {
    const docs = await EnvioMuestrasSucursal.find(scopeBorrador(req)).sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ ok: true, borradores: docs.map(dtoBorrador) });
  } catch(e) { responderError(res,e); }
};
const obtenerBorrador = async (req,res) => {
  try {
    if (!esId(req.params.id)) throw fallo(400,'ID_INVALIDO','Identificador inválido');
    const d = await EnvioMuestrasSucursal.findOne({ ...scopeBorrador(req), _id: req.params.id, destinoSucursalId: req.contextoEnvioSucursal.destino._id }).lean();
    if (!d) throw fallo(404,'BORRADOR_NO_ENCONTRADO','Borrador no disponible en esta sucursal');
    const actuales = await resolverItems(d.items, req.contextoEnvioSucursal.sucursal._id);
    res.json({ ok: true, borrador: dtoBorrador(d), items: actuales.filter(x => x.vigente).map(x => x.fila), omitidos: actuales.filter(x => !x.vigente).map(x => x.ref.claveItem) });
  } catch(e) { responderError(res,e); }
};
Object.assign(module.exports, { crearBorrador, actualizarBorrador, listarBorradores, obtenerBorrador });
