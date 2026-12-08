'use strict';

const path = require('path');
const mongoose = require('mongoose');

// ====== Cargar configuración del backend ======
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const BASE_ESPERADA = 'develop_DB';
const COLECCION = 'asociadocollections';
const CAMPOS = [
  ['serviciosHabilitados', 'serviciosHabilitadosTarifario'],
  ['serviciosComisionables', 'serviciosHabilitadosComisionables'],
];

const CADENA_CONEXION =
  process.env.DB_CNN ||
  process.env.MONGODB_URI ||
  process.env.MONGO_URI ||
  process.env.BD_CNN;

const opciones = process.argv.slice(2);

// ====== Ejecutar por defecto en modo diagnóstico ======
if (opciones.includes('--help')) {
  console.log('Uso desde la raíz del backend:');
  console.log('  node scripts/migrar-nombres-servicios-asociados-6A7.js');
  console.log('  node scripts/migrar-nombres-servicios-asociados-6A7.js --apply');
  process.exit(0);
}

if (opciones.some((opcion) => opcion !== '--apply') || opciones.filter((opcion) => opcion === '--apply').length > 1) {
  console.error('Argumentos inválidos. Usa --help para ver las opciones.');
  process.exit(1);
}

const aplicarCambios = opciones.includes('--apply');

// ====== Contar los campos existentes sin alterar documentos ======
async function diagnosticar(coleccion) {
  const resumen = [];
  for (const [anterior, nuevo] of CAMPOS) {
    const [antiguos, nuevos, conflictos, pendientes] = await Promise.all([
      coleccion.countDocuments({ [anterior]: { $exists: true } }),
      coleccion.countDocuments({ [nuevo]: { $exists: true } }),
      coleccion.countDocuments({ [anterior]: { $exists: true }, [nuevo]: { $exists: true } }),
      coleccion.countDocuments({ [anterior]: { $exists: true }, [nuevo]: { $exists: false } }),
    ]);
    resumen.push({ anterior, nuevo, antiguos, nuevos, conflictos, pendientes });
  }
  return resumen;
}

function mostrarDiagnostico(resumen) {
  for (const item of resumen) {
    console.log(`\n${item.anterior}  ->  ${item.nuevo}`);
    console.log(`  Con campo anterior: ${item.antiguos}`);
    console.log(`  Con campo nuevo:    ${item.nuevos}`);
    console.log(`  Pendientes:         ${item.pendientes}`);
    console.log(`  Conflictos (ambos): ${item.conflictos}`);
  }
}

// ====== Migración segura con nombres físicos de MongoDB ======
async function ejecutar() {
  if (!CADENA_CONEXION) {
    throw new Error('No se encontró conexión MongoDB. Revisa DB_CNN, MONGODB_URI, MONGO_URI o BD_CNN en el .env del backend.');
  }

  console.log('====== LABFRAY 6A.7 - Migración de servicios en Asociados ======');
  console.log(`Modo: ${aplicarCambios ? 'APLICAR CAMBIOS' : 'DIAGNÓSTICO (solo lectura)'}`);

  await mongoose.connect(CADENA_CONEXION, { serverSelectionTimeoutMS: 12000 });

  // ====== Prevenir cambios en otra base de datos ======
  const baseActual = mongoose.connection.db.databaseName;
  console.log(`Base conectada: ${baseActual}`);
  if (baseActual !== BASE_ESPERADA) {
    throw new Error(`Base inesperada: ${baseActual}. Se requiere ${BASE_ESPERADA}. No se modificaron documentos.`);
  }

  // ====== Verificar la colección física antes de continuar ======
  const base = mongoose.connection.db;
  const colecciones = await base.listCollections({ name: COLECCION }, { nameOnly: true }).toArray();
  if (colecciones.length !== 1) {
    throw new Error(`No existe ${COLECCION} en ${BASE_ESPERADA}. No se modificaron documentos.`);
  }
  const coleccion = base.collection(COLECCION);
  console.log(`Colección: ${COLECCION}`);
  console.log(`Documentos totales: ${await coleccion.countDocuments({})}`);

  const antes = await diagnosticar(coleccion);
  mostrarDiagnostico(antes);

  // ====== No sobreescribir campos nuevos preexistentes ======
  if (antes.some((item) => item.conflictos > 0)) {
    throw new Error('Hay documentos con ambos nombres del mismo campo. Revisar manualmente; se canceló la migración.');
  }

  if (!aplicarCambios) {
    console.log('\nDIAGNÓSTICO TERMINADO. No se modificó ningún documento.');
    console.log('Después de respaldar la colección, ejecuta el mismo comando añadiendo --apply.');
    return;
  }

  // ====== Renombrar campos sin transformar sus valores ======
  for (const [anterior, nuevo] of CAMPOS) {
    const filtro = { [anterior]: { $exists: true }, [nuevo]: { $exists: false } };
    const resultado = await coleccion.updateMany(filtro, { $rename: { [anterior]: nuevo } });
    console.log(`\nMigración ${anterior} -> ${nuevo}: coincidencias=${resultado.matchedCount}, modificados=${resultado.modifiedCount}`);
  }

  // ====== Validar que no queden campos antiguos ======
  const despues = await diagnosticar(coleccion);
  console.log('\n====== VERIFICACIÓN FINAL ======');
  mostrarDiagnostico(despues);
  if (despues.some((item) => item.antiguos !== 0 || item.conflictos !== 0)) {
    throw new Error('Verificación incompleta. Revisa los campos pendientes antes de iniciar el backend.');
  }

  console.log('\nMIGRACIÓN COMPLETA. Se renombraron los campos; no se modificaron sus arrays, tarifas ni porcentajes.');
}

// ====== Cerrar la conexión, incluso cuando ocurra un error ======
ejecutar()
  .catch((error) => {
    console.error(`\nERROR: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
