const mongoose = require('mongoose');
const { Schema } = mongoose;

// ====== Borrador logístico sin reserva física ======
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
}, { _id: false });
const schema = new Schema({
  sucursalId: { type: Schema.Types.ObjectId, ref: 'sucursalesCollection', required: true, immutable: true },
  destinoSucursalId: { type: Schema.Types.ObjectId, ref: 'sucursalesCollection', required: true, immutable: true },
  estado: { type: String, enum: ['BORRADOR'], default: 'BORRADOR', required: true },
  items: { type: [itemSchema], required: true },
  acondicionamiento: { type: acondicionamientoSchema, required: true },
  control: { type: controlSchema, required: true },
  registradoPor: { type: String, required: true, immutable: true },
  usuarioRegistro: { type: String, required: true, immutable: true },
  actualizadoPor: { type: String, required: true },
  usuarioActualizacion: { type: String, required: true },
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ sucursalId: 1, estado: 1, updatedAt: -1 });
module.exports = mongoose.models.EnvioMuestrasSucursal || mongoose.model('EnvioMuestrasSucursal', schema, 'enviosmuestrassucursales');
