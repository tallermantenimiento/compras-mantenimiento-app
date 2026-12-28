# REKIRA Multimedia R03 — candidata, no producción

**R03 sustituye la configuración de despliegue R02.** Consultar DEPLOY.md. La cuenta de servicio y los pasos R01/R02 descritos como antecedentes no se utilizan en R03.

R03 usa lectura REST de un pedido concreto sujeta a las reglas existentes de Firestore; el modo está deshabilitado hasta comprobar autorización. Si el acceso se deniega, no se intenta otra vía. El Worker no cambia reglas ni pedidos. Pruebas automáticas: 19/19 en SQLite y respuestas Firestore simuladas; falta verificar el acceso real y los dispositivos. Una vez vinculados los adjuntos, el identificador de pedido queda asociado a ese sector, incluso si se eliminan. La entrega durante una carga bloquea su finalización. Los roles del Worker no dependen del PIN del navegador.

## Alcance
- Operario: adjuntar al crear un pedido o desde un pedido existente; sin permisos de lectura, descarga, consulta, historial ni borrado.
- Central: adjuntar al crear un pedido o desde pedidos existentes (activos, entregados, históricos, buscador y anulados), consultar, reproducir, descargar y eliminar. Los archivos que Central sube no se distribuyen a terminales.
- Los pedidos, IDs, estados, URLs por sector y documentos Firestore mantienen el formato anterior, sin migración. No se guarda ningún archivo, URL de archivo ni clave en Firestore.
- El botón abre el Worker en una pestaña independiente del origen de la antigua aplicación. La clave multimedia solo se introduce en el origen del Worker; nunca se utiliza el PIN antiguo del sector. Se puede recordar voluntariamente en un dispositivo privado y revocar desde el Worker. Una clave distinta por persona/dispositivo permite trazabilidad real de esa credencial.
- El servidor autoriza cada petición. Verifica el sector del pedido contra Firestore con una cuenta de servicio de solo lectura al iniciar cada carga. La interfaz Central no es la frontera de seguridad.
- Archivos en D1 exclusivo, 512 KiB por fragmento y por petición; la carga se publica solo al finalizar todos los fragmentos. Reintento idempotente, reserva durante 1 h; la próxima carga limpia reservas caducadas. Cuota de 128 MiB de archivos activos/reservados, 8 archivos por pedido, fotos hasta 5 MiB, vídeos hasta 20 MiB. JPEG/PNG/WebP/MP4/MOV/WebM; reproducción depende del códec/navegador. No hay transcodificación automática. Seleccionar una foto/vídeo demasiado grande da error, no se modifica el pedido.
- Borrado lógico del registro y físico de los fragmentos activos; el historial conserva fecha, nombre y actor. Cloudflare Time Travel puede conservar las copias anteriores durante su ventana de recuperación. No equivale a borrado instantáneo de copias de seguridad.
- No hay descarga automática de multimedia en listados; se consulta únicamente al abrir Adjuntos.
- No se crea R2, no se cambia plan de facturación. D1 Free tiene límites propios y compartidos de cuenta. Verificar que haya una base gratuita disponible y capacidad antes de activar. El límite de 128 MiB se aplica a archivos activos/reservados, no al tamaño físico total de D1.

## Estado de validación
- Pruebas API y SQL con SQLite en memoria: `node --test multimedia/test.mjs` (Node 24).
- Se incluye prueba de interfaz con fotos y vídeo sintéticos, sin Firestore real: `node multimedia/browser-test.mjs` (Node 24, Playwright, Chromium ejecutable, ffmpeg; opcional CHROMIUM_PATH).
- El entorno de trabajo no tiene binario Chromium funcional, por lo que la prueba de navegador no pudo ejecutarse aquí. Se requiere completar esa prueba y las pruebas reales en Android/iPhone, Cloudflare D1 y Firebase de prueba.
- La configuración del endpoint en `rekira-media-config.js` está vacía deliberadamente. Si no está configurado, la función no aparece; la app sigue funcionando como antes.
- En la terminal se añade el SDK Firebase Auth compat de la misma versión, ya que el archivo firebase-config.js existente invoca firebase.auth().

## Preparación de entorno de pruebas (no ejecutar en producción)
1. Crear un proyecto Firestore de prueba con documentos de muestra en `pedidos` (campos sector e ID reales de prueba) y una identidad de servicio exclusiva con permiso de solo lectura (p. ej. Cloud Datastore Viewer) en ese proyecto. No utilizar el proyecto de producción para las pruebas. Configurar también las páginas de prueba para apuntar al proyecto de prueba.
2. En la cuenta Cloudflare Free, crear D1 `rekira-multimedia-candidata` (si existe disponibilidad), copiar wrangler.toml.example a wrangler.toml y completar el UUID D1 y FIRESTORE_PROJECT. Mantener el Worker separado de VEKTRA, LDH y NEXO.
3. Desde multimedia, con Wrangler autenticado en la cuenta correcta:
   - `wrangler d1 execute rekira-multimedia-candidata --remote --file=schema.sql`
   - `wrangler secret put FIRESTORE_SERVICE_ACCOUNT_JSON` (JSON de la identidad de servicio de prueba; no subir al repositorio, no escribir en chat).
   - `wrangler secret put MEDIA_KEYS_JSON` (objeto JSON, clave = SHA-256 hexadecimal de un token aleatorio de al menos 32 caracteres; valor = {"role":"central","actor":"Identidad"} o {"role":"terminal","sector":"slug-exacto","actor":"Identidad"}). Usar tokens aleatorios únicos, no PINs existentes ni claves cortas. Por ejemplo, generar con `openssl rand -hex 32`; calcular SHA-256 sin salto de línea. Entregar códigos por canal privado, no vía repositorio ni URL.
   - `wrangler deploy` apuntando exclusivamente a la candidata.
4. En la copia local de las páginas de prueba, completar REKIRA_MEDIA_WORKER con la URL HTTPS raíz del Worker candidato. No cambiar main, GitHub Pages ni la configuración de los pedidos reales. Los archivos de configuración de pruebas no deben contener secretos.
5. Validar creación de pedidos normales y con adjuntos desde ambos roles, edición/estados, varios sectores, fotografías/cámara/galería, vídeo reproducible, descarga idéntica, eliminación con historial, cancelación, pérdida de red, reintento, cuota, permisos de acceso cruzado, iOS/Android, ventanas emergentes bloqueadas. Comprobar logs/cuotas/coste.
6. Solo tras aprobación, preparar nueva configuración de producción y credenciales de solo lectura allí; activar endpoint, publicar candidato y probar con un único sector. Mantener rollback a la rama de respaldo y deshabilitar multimedia dejando URL vacía si hubiera incidencia.

## Referencia de respaldo
Rama `respaldo-rekira-20261228`, commit base `df37725f1f965b3da7cc395dc9386f108f46eb1e`. No modificar `main` durante las pruebas.

## R02 — Entrega y archivado de multimedia
- Pulsar Entregado en Central consulta el número de archivos activos/reservados. Si hay adjuntos, pide conservar o eliminar; Cancelar no altera el pedido. Si no hay, continúa sin pedir decisión adicional.
- El Worker solicita la decisión en su ventana autenticada. Central comprueba origen, ventana, pedido y UUID de operación antes de guardar el estado y la decisión en Firestore. No transfiere claves multimedia a la página antigua.
- El servidor consulta Firestore mediante su cuenta de solo lectura y solo admite finalizar la eliminación si la entrega y la misma decisión/operación están confirmadas. Borrado en una transacción D1, historial de nombre/autor/fecha y actor de entrega conservado.
- Un error al guardar la entrega nunca borra archivos. Si falla D1 tras guardar la entrega, se puede reintentar o abrir Revisar multimedia desde el histórico. No es una transacción atómica entre Firebase y D1.
- Entregas marcadas por la terminal: conservan los adjuntos hasta que Central decida en Revisar multimedia. La terminal no tiene permisos de lectura ni borrado. No se admiten nuevas cargas sobre pedidos entregados; Central puede devolver el pedido a pendiente si necesita adjuntar más.
- Configurar CENTRAL_ORIGIN en el Worker con el origen HTTPS exacto de la Central (sin ruta ni barra final). Conservar las pruebas de aislamiento y hacer QA de ventana emergente, móvil, errores/reintentos y datos reales antes de activar.
- Se han aprobado 14 pruebas del servidor con SQLite simulado; la integración Firebase/Cloudflare de producción y la interfaz de navegador aún requieren validación.
