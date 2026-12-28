# REKIRA Multimedia R02 — despliegue pendiente

D1 independiente creada y comprobada en el panel Cloudflare el 28/12/2026:
`rekira-multimedia-r02` (UUID `bf2c631d-8037-4ad5-a101-5de010206708`).
Se verificaron los objetos media, media_chunks, media_order y media_quota.
No se activó R2 ni se cambió el plan. El panel indicaba 4 de 10 bases antes de crearla y límites gratuitos de 5 GB/5M lecturas/100k escrituras diarios de cuenta (almacenamiento total, lecturas/escrituras diarias). La aplicación limita los archivos a 128 MiB activos.

El proyecto Firebase devuelve acceso denegado por política de la organización. Solicitar a un administrador autorizado una identidad de servicio de solo lectura para el proyecto compras-mantenimiento-app, sin modificar reglas ni pedidos. Si la organización no permite claves JSON, adaptar el diseño a una identidad autorizada; no sortear la política.

Secretos de GitHub Actions necesarios (no introducir en el repositorio ni en el chat):
- CLOUDFLARE_API_TOKEN: token temporal de la cuenta autorizada, permisos Workers Scripts Edit y D1 Edit, ámbito limitado a la cuenta. Revocar al finalizar.
- CLOUDFLARE_ACCOUNT_ID
- FIRESTORE_SERVICE_ACCOUNT_JSON: identidad exclusiva de solo lectura.
- REKIRA_MEDIA_CREDENTIALS_JSON: array de credenciales aleatorias únicas, con actor, role, token y sector para cada terminal. Entregar las claves por canal seguro; no reutilizar PIN ni publicar en URL.

Solo después de verificar permisos y cuota gratuita de GitHub Actions/Cloudflare, añadir o actualizar `multimedia/deploy-request.txt` con `REKIRA_FREE_CONFIRMED` en la rama candidata. No existe aún dicho archivo. Esto ejecutará el despliegue inicial, sin modificar main. El script comprueba la D1 exacta y rechaza sobrescribir un Worker existente. Realiza una comprobación de lectura y roles contra Firebase. No registra los secretos.

Tras pasar estas verificaciones, completar pruebas reales de interfaz, dispositivos y cargas con pedidos de prueba autorizados, comprobar plan, enlaces y respaldo. Activar la URL del Worker en la configuración pública y publicar únicamente tras validación. Rollback: respaldo-rekira-20261228 / df37725f1f965b3da7cc395dc9386f108f46eb1e.
