const mongoose = require('mongoose');
const EnvioMuestrasSucursal = require('../models/Gestion/EnvioMuestrasSucursal');
const Correlativo = require('../models/Gestion/EnvioMuestrasSucursalCorrelativo');

// ====== Instalación explícita de índices sin eliminar datos ni índices existentes ======
(async () => {
  try {
    const uri = process.env.LABFRAY_MONGO_URI;
    const dbName = process.env.LABFRAY_MONGO_DB;
    if (!uri || !dbName || ['admin', 'local', 'config', 'test'].includes(dbName)) throw new Error('Configure LABFRAY_MONGO_URI y LABFRAY_MONGO_DB con la base de destino.');
    await mongoose.connect(uri, { dbName, autoIndex: false, autoCreate: false });
    console.log(`Base de datos: ${mongoose.connection.name}`);
    const indices = await EnvioMuestrasSucursal.asegurarIndices();
    try { await Correlativo.createCollection(); } catch (e) { if (e.code !== 48) throw e; }
    console.log(indices.map(i => ({ nombre: i.name, unique: !!i.unique, filtro: i.partialFilterExpression || null })));
    console.log('Índices de Envío de Muestras Sucursal verificados.');
  } catch (e) {
    console.error('No se pudo garantizar la exclusividad de envíos:', e.message);
    process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
})();
