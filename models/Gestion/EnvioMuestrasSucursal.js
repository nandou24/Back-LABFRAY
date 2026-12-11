const mongoose = require('mongoose');
const { Schema } = mongoose;

// ====== Borrador logístico con reserva exclusiva ======
const acondicionamientoSchema = new Schema({
  embalaje: { type: String, enum: ['CONTENEDOR_TERMICO', 'NEVERA_PORTATIL', 'OTRO'], required: true },
  precinto: { type: String, default: '', maxlength: 120 },
  observaciones: { type: String, default: '', maxlength: 2000 },
}, { _id: false });
const controlSchema = new Schema({
  recuento: { type: Boolean, default: false }, etiquetas: { type: Boolean, default: false },
  embalaje: { type: Boolean, default: false }, incidencias: { type: Boolean, default: false },
}, { _id: false });
const itemSchema = new Schema({
  claveItem: { type: String, required: true },
  versionOrigen: { type: Number, required: true, min: 0 },
  cantidad: { type: Number, min: 1, default: undefined },
}, { _id: false });
const schema = new Schema({
  sucursalId: { type: Schema.Types.ObjectId, ref: 'sucursalesCollection', required: true, immutable: true },
  destinoSucursalId: { type: Schema.Types.ObjectId, ref: 'sucursalesCollection', required: true, immutable: true },
  estado: { type: String, enum: ['BORRADOR', 'PREPARADO', 'ANULADO'], default: 'BORRADOR', required: true },
  codigoEnvio: { type: String, trim: true, default: undefined },
  preparacion: { type: new Schema({ fecha: { type: Date, required: true }, responsableId: { type: String, required: true }, usuario: { type: String, required: true }, nombreCompleto: { type: String, required: true } }, { _id: false }), default: undefined },
  // ====== Auditoría de modificaciones ordinarias previas al despacho ======
  historialPreparacion: { type: [new Schema({ fecha: { type: Date, required: true }, responsableId: { type: String, required: true }, usuario: { type: String, required: true }, nombreCompleto: { type: String, required: true }, versionAnterior: { type: Number, required: true }, itemsAnteriores: { type: [itemSchema], required: true }, acondicionamientoAnterior: { type: acondicionamientoSchema, required: true }, controlAnterior: { type: controlSchema, required: true } }, { _id: false })], default: undefined },
  itemsPreparados: { type: [Schema.Types.Mixed], default: undefined },
  items: { type: [itemSchema], required: true },
  acondicionamiento: { type: acondicionamientoSchema, required: true },
  control: { type: controlSchema, required: true },
  registradoPor: { type: String, required: true, immutable: true },
  usuarioRegistro: { type: String, required: true, immutable: true },
  nombreRegistrador: { type: String, trim: true, default: '', immutable: true },
  anulacion: {
    type: new Schema({ motivo: { type: String, required: true, maxlength: 500 }, fecha: { type: Date, required: true }, responsableId: { type: String, required: true }, usuario: { type: String, required: true }, nombreCompleto: { type: String, required: true } }, { _id: false }),
    default: undefined,
  },
  actualizadoPor: { type: String, required: true },
  usuarioActualizacion: { type: String, required: true },
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ sucursalId: 1, estado: 1, updatedAt: -1 }, { name: 'sucursalId_1_estado_1_updatedAt_-1' });
// ====== Un recipiente no puede pertenecer a dos envíos activos ======
schema.index({ 'items.claveItem': 1 }, { unique: true, partialFilterExpression: { estado: { $in: ['BORRADOR', 'PREPARADO', 'DESPACHADO'] } }, name: 'exclusividad_recipiente_envio_ciclo' });
schema.index({ codigoEnvio: 1 }, { unique: true, partialFilterExpression: { codigoEnvio: { $type: 'string' } }, name: 'codigo_envio_sucursal_unico' });
// ====== Verificar índices físicos incluso con autoIndex deshabilitado ======
let comprobacionIndices;
const canon = valor => Array.isArray(valor) ? valor.map(canon).sort() : valor && typeof valor === 'object' ? Object.fromEntries(Object.keys(valor).sort().map(k => [k, canon(valor[k])])) : valor;
schema.statics.asegurarIndices = async function () {
  if (!comprobacionIndices) {
    comprobacionIndices = (async () => {
      const coleccion = this.collection;
      const requeridos = schema.indexes();
      let indices;
      try { indices = await coleccion.indexes(); }
      catch (e) { if (e.code !== 26 && e.codeName !== 'NamespaceNotFound') throw e; indices = []; }
      for (const [key, opciones] of requeridos) {
        if (!indices.some(i => i.name === opciones.name)) await coleccion.createIndex(key, opciones);
      }
      indices = await coleccion.indexes();
      for (const [key, opciones] of requeridos) {
        const actual = indices.find(i => i.name === opciones.name);
        if (!actual || JSON.stringify(actual.key) !== JSON.stringify(key) || !!actual.unique !== !!opciones.unique || JSON.stringify(canon(actual.partialFilterExpression || null)) !== JSON.stringify(canon(opciones.partialFilterExpression || null)) || actual.sparse || actual.expireAfterSeconds != null || (actual.collation && actual.collation.locale !== 'simple')) throw new Error(`Definición incorrecta del índice ${opciones.name}`);
      }
      return indices;
    })().finally(() => { comprobacionIndices = null; });
  }
  return comprobacionIndices;
};
module.exports = mongoose.models.EnvioMuestrasSucursal || mongoose.model('EnvioMuestrasSucursal', schema, 'enviosmuestrassucursales');
