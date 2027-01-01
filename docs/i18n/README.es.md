# Agyvora

**Beyond Agent Boundaries.**

[English](../../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

Agyvora conecta Antigravity con OpenCode para que puedas elegir modelos, adjuntar archivos, revisar acciones y delegar tareas sin salir del chat.

[OpenCode V2](https://opencode.ai/docs/) · [Antigravity CLI](https://antigravity.google/docs/getting-started/) · [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Google](https://antigravity.google/terms/) · [SECURITY.md](../SECURITY.md) · [MIT License](../../LICENSE)

**Antes de conectar:** proyecto independiente sin certificación de Google. MIT cubre el complemento. Al servicio se aplican las condiciones de Google, los acuerdos empresariales y las condiciones del modelo elegido. Usa el entorno oficial sin modificar mediante interfaces compatibles. No uses credenciales de suscripción directamente en aplicaciones de terceros, no modifiques ni eludas el entorno, no lo conviertas en un proxy de modelos o motor de inferencia externo y no compartas, agrupes ni revendas derechos individuales. Las interacciones pueden registrarse y someterse a revisión humana. Evita información confidencial. Eres responsable de permisos, acciones y costes.

## Funcionamiento

```mermaid
flowchart TD
  Start(["Enviar tarea en OpenCode"]) --> Plugin["Agyvora · complemento local"]
  Plugin -->|ACP| CLI["CLI oficial de AGY"]
  CLI -->|Consulta al modelo| Cloud["Servicio de Google y modelo"]
  CLI -->|Herramienta MCP| Gate{"¿OpenCode lo permite?"}
  Gate -->|Sí| Run["Ejecutar localmente"]
  Gate -->|No| Stop["Comunicar rechazo"]
  Cloud --> Reply["AGY procesa los resultados"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode muestra la respuesta y los cambios"])
```

El complemento del servidor verifica el anfitrión y la CLI, descubre los modelos e intercambia mensajes ACP por entrada y salida estándar. AGY gestiona la autenticación y las decisiones del agente. Agyvora vincula cada sesión al proyecto y la conexión, transmite respuestas, diferencias y solicitudes de permiso y comunica las cancelaciones. El puente MCP de cada sesión respeta los permisos de OpenCode. Las operaciones nativas de AGY tienen sus propias reglas. Build puede editar archivos automáticamente. Plan no aísla el sistema. Al cambiar de modelo o reenviar el historial pueden transmitirse adjuntos y resultados de herramientas.

## Requisitos

Node.js 22.13.0 o posterior, OpenCode V2 y la CLI oficial de AGY. El archivo publicado no requiere instalar dependencias con npm, Python, TypeScript global ni Bun por separado.

| Componente | Mínimo | Versión de recuperación |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode debe ofrecer `session.context` y `session.form` (`create`, `get`, `cancel`). Si falta alguna función, usa la versión de recuperación indicada.

Se admiten versiones estables compatibles de la misma versión mayor. Las imágenes, las bifurcaciones y las métricas dependen del anfitrión. Una versión incompatible o un fallo de negociación de ACP v1 detiene la integración. No hay actualizaciones automáticas.

Plataformas objetivo: macOS arm64, Linux x64 y Windows x64. En macOS se admite una huella conocida, firma de Google y notarización para versiones desconocidas, o una huella fijada manualmente. Linux y Windows requieren fijarla y usan OpenCode para editar. Solo macOS admite escritura directa por ACP. Windows usa canalizaciones locales. Evita recursos de red y rutas de dispositivos. WSL tiene su propio entorno Linux.

En Plan, el puente de OpenCode solo permite lectura, búsqueda, consultas de código sin cambios y consultas Git autorizadas. Bloquea comandos, edición, delegación y herramientas desconocidas. AGY y otros servicios tienen controles propios. Si se interrumpen los eventos, usa `/reload` para recuperar las conversaciones y los menús.

## Instalación

### Recomendado: un solo comando (OpenCode 2.7.0)

Comprueba el editor en npm y la verificación en la [versión de GitHub](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0). Usa el registro público de npm.

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode instala el complemento globalmente sin descarga manual. Para comprobarlo por tu cuenta, compara antes `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` con el SHA-512 de la versión. Detente si falta o no coincide.

1. Verifica AGY e inicia sesión con `agy` (pasos 2–3 de abajo). Ejecuta `/reload` y `/agy-doctor` en un proyecto vacío de confianza.
2. `/connect` → **AGY Agent** → `/models`. Con `confirmProject` en `false` por defecto, se puede enviar contexto sin preguntar. Para solicitar confirmación, sustituye la entrada global por el ejemplo del paso 4 antes de conectarte.

Google puede guardar datos y permitir su revisión humana. Al cambiar de proveedor puedes compartir historial, adjuntos y resultados de herramientas. Evita los secretos. Revisa ambos sistemas de permisos: Build puede editar automáticamente y Plan no aísla archivos. Delegar puede consumir cuota adicional.

### Alternativa: configuración o instalación manual

Si ya usaste el comando, omite el paso 1 y evita duplicar la entrada.

**Enlace directo de npm** · [Descargar](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**Comando npm** para una carpeta vacía. El mismo archivo está disponible en GitHub.

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub:** descarga el paquete de la [versión](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) sin npm. **npm:** comprueba el [editor](https://www.npmjs.com/package/opencode-agyvora) y espera a que la versión confirme la verificación. Compara ambos tipos de descarga con el [SHA-256](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256). Detente si no coincide.

macOS: `shasum -a 256` · Linux: `sha256sum` · PowerShell: `Get-FileHash -Algorithm SHA256`

**npm:** OpenCode vuelve a descargar la versión fijada del paso 4. Usa el mismo registro público verificado. No hace falta una instalación global. **Manual:** para usar los bytes verificados, ejecuta `tar -xzf opencode-agyvora-1.0.0.tgz`.

2. Inicia sesión con `agy`. En el equipo donde se ejecuta el servicio de OpenCode comprueba:

`node -v` · `opencode --version` · `agy --version` · `agy acp --help`

3. Localiza el ejecutable con `command -v agy` o `Get-Command agy.exe`. Compara el SHA-256 del [archivo oficial de AGY](https://github.com/google-antigravity/antigravity-cli/releases) con el publicado antes de extraerlo. Calcula después la huella del **ejecutable** verificado y configura el entorno antes de iniciar el servicio.

```sh
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

En Linux puedes usar `sha256sum`. `AGYVORA_PATH` indica la ruta absoluta de AGY. En su ausencia se busca en `.local/bin` del usuario y los directorios absolutos de PATH. `AGYVORA_NODE` indica la ruta absoluta de un Node fiable para procesos auxiliares. `AGYVORA_SHA256` contiene 64 dígitos hexadecimales. Una discrepancia impide la carga. Verifica de nuevo tras actualizar y guarda la configuración de confianza fuera del proyecto.

4. Añade una sola entrada a `plugins` en `opencode.jsonc` sin sustituir las demás. Solo para la instalación manual, sustituye el nombre y versión por la ruta absoluta a `package`, por ejemplo `C:/Tools/Agyvora/package`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "en", "confirmProject": true }
    }
  ]
}
```

5. En un proyecto vacío de confianza, ejecuta `/reload` y `/agy`. Elige **AGY Agent** en `/connect`, un modelo concreto en `/models` y el esfuerzo en `/variants`. Vuelve con `/sessions`. Las peticiones reales pueden gastar cuota. Esc no revierte acciones completadas.

## Comandos de la terminal

| Comando | Función |
| --- | --- |
| `/agy` | Ayuda, también `/agy-help`. Se conserva `/help` |
| `/agy-status` | Comprueba la selección de AGY sin verificar la sesión |
| `/agy-doctor` | Comprueba la versión local e indica cómo verificar la CLI |
| `/agy-usage` | Consulta explícita con `agy usage --json`, posiblemente en caché, sin turno de modelo |
| `/agy-about` | Licencia y condiciones del servicio |

## Configuración y comportamiento

| Opción | Valor inicial | Efecto |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` para chino simplificado, inglés en los demás casos |
| `confirmProject` | `false` | Pide confirmación antes de compartir el contexto (recomendado) |
| `append` | `""` | Añade instrucciones a AGY |
| `agents` | `{}` | Vincula roles de OpenCode con roles verificados de AGY |
| `defaultCustomizations` | `false` | Activa las personalizaciones predeterminadas de la CLI |
| `compactHost` | `false` | Usa un rol reducido en Build y Plan de nivel superior |
| `compactHostScope` | `project` | Plantilla de `project` o `user` |
| `childIdleMs` | `15000` | Inactividad de sesiones secundarias, 1000–300000 ms |

Otros tiempos en milisegundos: `sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`, `queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs`, `cancelTimeoutMs`. Ejemplo: `"modelCacheMs": 300000, "queryTimeoutMs": 20000`. Un valor inválido impide el inicio. El proyecto no puede relajar los límites de seguridad.

Para `compactHost` revisa la salida de `node host-profile.mjs` y guárdala sin cambios en UTF-8 con LF en `.agents/agents/opencode-host-v1.md` del proyecto o `.gemini/config/agents/opencode-host-v1.md` del directorio personal. Los roles explícitos tienen prioridad. Desactívalo si falta la plantilla o el puente. El hook opcional `opencode-hook.mjs` orienta las peticiones hacia las herramientas del anfitrión mediante PreToolUse. Su instalación es manual.

`/fork` usa una bifurcación nativa cuando es compatible y segura. En otros casos inicia una sesión con historial visible limitado. Orchestrator es experimental y exige modelos y niveles de esfuerzo compatibles. El complemento no puede confirmar el ejecutor remoto.

Si otro chat toma el control de la conversación de AGY vinculada, la reanudación automática inicia una nueva conversación con el historial visible del chat actual o se detiene si la conversación está en uso. `requestTimeoutMs` también limita cada espera de almacenamiento del proyecto. Las escrituras pendientes mantienen su orden en ese espacio de trabajo.

## Actualización y preguntas frecuentes

El pie muestra la tasa de aciertos de caché si hay espacio. Si desaparece, amplía la terminal.
Al mover un chat a otro espacio de trabajo, el pie deja de mostrar los valores anteriores de uso del contexto y aciertos de caché.

Si no tienes `plugin add`, usa el ejemplo de configuración anterior. Si falta la conversación, usa `/new`.
`queryTimeoutMs` incluye la espera de la verificación de la CLI. Si la búsqueda de modelos agota el tiempo, comprueba `agy models` en el entorno del servicio antes de reintentar.

Si faltan comandos, revisa el directorio raíz y la versión y ejecuta `/reload`. Estos comandos son independientes de los Markdown de desarrollo. Para problemas de conexión o cuota revisa el entorno del servicio, el inicio de sesión, la firma o huella, `agy models` y la compatibilidad con JSON. Comprueba los permisos de ambas aplicaciones y los hooks.

Para actualizar o volver atrás, cambia la versión de npm o la ruta al directorio verificado y recarga. Para desinstalar, elimina la entrada, recarga y borra solo el directorio dedicado y los roles o hooks instalados manualmente. Se conservan el acceso de la CLI y el historial.

## Desarrollo

Los responsables pueden comparar las versiones objetivo con las últimas versiones estables en GitHub mediante `npm run upstream`. El script no se distribuye con el complemento ni recopila información de usuarios ni actualiza programas.

Consulta docs/CONTRIBUTING.md, docs/configuration.md y docs/architecture.md en el repositorio. `npm run docs:sync` indica qué documentos relacionados hay que actualizar. Instala las dependencias de desarrollo, comprueba el código, ejecuta las pruebas y valida el paquete.

`npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run pack:check`

`npm run format` · `npm run format:check` · `npm run lint` · `npm run typecheck` · `npm run docs:check` · `npm run coverage` · `npm run audit:dev`

`npm run ready` · `npm run review` · `npm run verify`
