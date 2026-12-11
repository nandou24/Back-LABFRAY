const { Router } = require('express');
const { validarJWT } = require('../../middlewares/validar-token');
const { contextoSucursal, bandeja, crearBorrador, actualizarBorrador, listarBorradores, obtenerBorrador, anularBorrador, validarIndiceReserva, registrarEnvio } = require('../../controllers/Gestion/envioMuestrasSucursalController');
const router = Router();

router.use(validarJWT);

// ====== El acceso al envio no concede permisos clinicos ni de Central ======
router.use((req, res, next) => {
  const permitido = (req.user?.rutasPermitidas || []).some(r =>
    String(r.urlRuta || '').trim().replace(/\/+$/, '').toLowerCase() === '/pages/envio-muestras-sucursal');
  if (!permitido) return res.status(403).json({ ok: false, codigo: 'RUTA_NO_AUTORIZADA', msg: 'No tiene permiso para Envío de muestras en esta sede' });
  next();
});
router.use(contextoSucursal);
router.use(validarIndiceReserva);
router.get('/bandeja', bandeja);
router.get('/borradores', listarBorradores);
router.get('/borradores/:id', obtenerBorrador);
router.post('/borradores', crearBorrador);
router.put('/borradores/:id', actualizarBorrador);

router.post('/borradores/:id/anular', anularBorrador);
router.post('/preparacion', registrarEnvio);
// ====== Compatibilidad con el endpoint anterior de registro ======
router.post('/registrar', registrarEnvio);

module.exports = router;
