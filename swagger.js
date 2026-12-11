const PORT = process.env.PORT || 3001;

const spec = {
  openapi: '3.0.3',
  info: {
    title: 'RunLab Agrimpex API',
    version: '1.0.0',
    description:
      'API REST del backend RunLab Agrimpex (QA Dashboard). ' +
      'Las rutas bajo `/api` (excepto `/api/health`, `/api/profile-admin` y `/api/system`) se resuelven por perfil mediante el header `X-Profile-Id`; si no se envía, se usa el perfil activo. ' +
      'Algunos módulos pueden responder 403 cuando la feature correspondiente está deshabilitada para el perfil. ' +
      'Los eventos en tiempo real se transmiten por Socket.io (sala `profile:<id>`), fuera de este spec REST. ' +
      '`runtime:apps-status` publica el mismo snapshot que `GET /api/runtime/apps/status`; su payload público no incluye variables de entorno, tokens ni secretos.',
  },
  servers: [{ url: `http://localhost:${PORT}`, description: 'Servidor local' }],
  tags: [
    { name: 'Health', description: 'Estado del backend (no requiere X-Profile-Id)' },
    { name: 'Profile Admin', description: 'Gestión global de perfiles (no requiere X-Profile-Id)' },
    { name: 'System', description: 'Actualización del dashboard/repos (no requiere X-Profile-Id)' },
    { name: 'Config', description: 'Configuración del perfil/proyecto' },
    { name: 'Features', description: 'Feature flags por perfil' },
    { name: 'Tests', description: 'Catálogo y ejecución de tests Playwright' },
    { name: 'Env', description: 'Archivos .env y variables del proyecto' },
    { name: 'Entornos', description: 'Entornos guardados por perfil (/api/profiles)' },
    { name: 'Reports', description: 'Reportes y analítica de ejecuciones' },
    { name: 'Automation', description: 'Configuración y tareas de automatización/instalación' },
    { name: 'Schedules', description: 'Calendarización de ejecuciones' },
    { name: 'Docker', description: 'Operaciones Docker/Selenium grid' },
    { name: 'TxtData', description: 'Datos TXT del perfil/proyecto' },
    { name: 'JsonData', description: 'Datos JSON y snapshots' },
    { name: 'Errors', description: 'Imágenes/artefactos de errores' },
    { name: 'Runtime Apps', description: 'Readiness de aplicaciones bajo prueba (runtime), separado de proyectos Playwright' },
  ],
  components: {
    securitySchemes: {
      ProfileId: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Profile-Id',
        description:
          'ID del perfil a operar (p. ej. "perfil-1"). Opcional: si se omite, resolveProfile usa el perfil activo.',
      },
    },
    parameters: {
      ProfileIdHeader: {
        name: 'X-Profile-Id',
        in: 'header',
        required: false,
        schema: { type: 'string' },
        description: 'ID del perfil. Si se omite, se usa el perfil activo.',
      },
      ProfileIdPath: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'ID del perfil',
      },
      EntornoNamePath: {
        name: 'name',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'Nombre del entorno guardado',
      },
      ReportIdPath: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'ID del reporte/ejecución',
      },
      ScheduleIdPath: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'ID del schedule',
      },
    },
    schemas: {
      HealthStatus: {
        type: 'object',
        description: 'Liveness del proceso. No consulta filesystem ni configuración de perfil.',
        required: ['status', 'uptimeSeconds', 'version'],
        properties: {
          status: { type: 'string', enum: ['ok', 'degraded', 'unhealthy'] },
          uptimeSeconds: { type: 'integer', minimum: 0 },
          version: { type: 'string' },
        },
      },
      HealthCheck: {
        type: 'object',
        required: ['id', 'status'],
        properties: {
          id: {
            type: 'string',
            enum: [
              'profiles', 'reports', 'evidenceGallery',
              'profile', 'projectPath', 'playwrightKit', 'scheduler', 'socket', 'dockerGrid',
            ],
            description: 'Identificador estable del check; `dockerGrid` corresponde a Docker/Grid.',
          },
          status: { type: 'string', enum: ['ok', 'degraded', 'unhealthy', 'not_configured'] },
          message: { type: 'string', description: 'Mensaje genérico; nunca contiene rutas ni valores de entorno.' },
        },
      },
      HealthDetail: {
        type: 'object',
        required: ['status', 'uptimeSeconds', 'checks', 'failedChecks'],
        properties: {
          status: { type: 'string', enum: ['ok', 'degraded', 'unhealthy'] },
          uptimeSeconds: { type: 'integer', minimum: 0 },
          checks: {
            type: 'object',
            required: ['critical', 'informational'],
            properties: {
              critical: { type: 'array', items: { $ref: '#/components/schemas/HealthCheck' } },
              informational: { type: 'array', items: { $ref: '#/components/schemas/HealthCheck' } },
            },
          },
          failedChecks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Ids con estado `degraded` o `unhealthy`; `not_configured` no cuenta como fallo.',
          },
        },
      },
      Error: {
        type: 'object',
        properties: {
          error: { type: 'string' },
          message: { type: 'string' },
          raw: { type: 'string' },
        },
      },
      Success: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          message: { type: 'string' },
        },
      },
      ProfileAvatar: {
        type: 'object',
        description: 'Avatar generado en la UI; el backend persiste style y seed, nunca la imagen.',
        required: ['style', 'seed'],
        properties: {
          style: { type: 'string', enum: ['notionists', 'lorelei', 'micah', 'bottts'] },
          seed: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
      Profile: {
        type: 'object',
        required: ['id', 'name', 'createdAt', 'avatar'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          createdAt: { type: 'string' },
          avatar: { $ref: '#/components/schemas/ProfileAvatar' },
        },
        additionalProperties: true,
      },
      RuntimeApp: {
        type: 'object',
        required: ['id', 'name', 'healthUrl'],
        description: 'Configuración explícita de una app bajo prueba. Nunca se infiere de projectPath.',
        properties: {
          id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
          name: { type: 'string' },
          cwd: { type: 'string', description: 'Directorio verificado donde se ejecuta startCommand.' },
          healthUrl: { type: 'string', format: 'uri', description: 'HTTP(S) exacto; scheme, host y puerto relevantes.' },
          startCommand: { type: 'array', items: { type: 'string' }, description: 'argv sin shell.' },
          stopCommand: { type: 'array', items: { type: 'string' }, nullable: true },
          autoStart: { type: 'boolean', default: false },
          healthExpected: { type: 'string', enum: ['http', '2xx', 'json'], default: 'http' },
          startTimeoutMs: { type: 'integer', minimum: 1000, default: 60000 },
        },
        additionalProperties: false,
      },
      RuntimeAppStatus: {
        type: 'object',
        required: ['id', 'name', 'healthUrl', 'status', 'managed', 'source'],
        description: 'Estado público. No incluye env, tokens, credenciales ni secretos.',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          healthUrl: { type: 'string' },
          status: { type: 'string', enum: ['not-configured', 'unknown', 'starting', 'running', 'down'] },
          checkedAt: { type: 'string', format: 'date-time' },
          lastRunningAt: { type: 'string', format: 'date-time', nullable: true },
          lastError: { type: 'string', description: 'Sanitizado; no contiene secretos.' },
          managed: { type: 'boolean', description: 'true sólo si RunLab inició y posee el proceso.' },
          pid: { type: 'integer', nullable: true },
          source: { type: 'string', enum: ['profile', 'remote-agent', 'config-error'] },
          autoStart: { type: 'boolean' },
          healthExpected: { type: 'string', enum: ['http', '2xx', 'json'] },
        },
        additionalProperties: false,
      },
      RuntimeAppsSnapshot: {
        type: 'object',
        required: ['profileId', 'checkedAt', 'allRunning', 'allConfigured', 'apps'],
        properties: {
          profileId: { type: 'string' },
          checkedAt: { type: 'string', format: 'date-time', nullable: true },
          allRunning: { type: 'boolean' },
          allConfigured: { type: 'boolean' },
          apps: { type: 'array', items: { $ref: '#/components/schemas/RuntimeAppStatus' } },
        },
        additionalProperties: false,
      },
      RuntimeAppsActionResult: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          snapshot: { $ref: '#/components/schemas/RuntimeAppsSnapshot' },
          results: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              properties: { ok: { type: 'boolean' }, reason: { type: 'string' } },
              additionalProperties: true,
            },
          },
        },
        additionalProperties: true,
      },
      Config: {
        type: 'object',
        properties: {
          projectPath: { type: 'string' },
          envPath: { type: 'string' },
          playwrightCmd: { type: 'string' },
          pytestCmd: { type: 'string' },
          txtFolderPath: { type: 'string' },
          seleniumRemoteUrl: { type: 'string' },
          errorImagesPath: { type: 'string' },
          jsonDataPath: { type: 'string' },
          runtimeApps: { type: 'array', items: { $ref: '#/components/schemas/RuntimeApp' } },
          waitForApps: { type: 'boolean', default: false },
          requireApps: { type: 'boolean', default: false },
          evidence: { $ref: '#/components/schemas/EvidenceConfig' },
          projectFeatures: {
            type: 'object',
            properties: {
              mcp: {
                type: 'object',
                properties: {
                  detected: { type: 'boolean' },
                  signals: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: true,
      },
      EvidenceConfig: {
        type: 'object',
        description: 'Perfil de evidencia inyectado al kit Playwright (RUNLAB_SCREENSHOT_*).',
        properties: {
          screenshot: { type: 'string', enum: ['always', 'only-on-failure', 'off'] },
          video: { type: 'string', enum: ['on', 'off', 'retain-on-failure', 'on-first-retry'] },
          trace: { type: 'string', enum: ['on', 'off', 'retain-on-failure', 'on-first-retry'] },
          fullPage: { type: 'boolean' },
          imageFormat: { type: 'string', enum: ['png', 'jpeg', 'jpg'], default: 'png' },
          imageQuality: { type: 'integer', minimum: 1, maximum: 100, default: 90 },
          scale: { type: 'string', enum: ['css', 'device'], default: 'css' },
        },
        additionalProperties: true,
      },
      EvidenceItem: {
        type: 'object',
        description: 'Evidencia publicada por un reporte o por la carpeta de errores.',
        required: ['id', 'name', 'kind', 'source', 'url'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          displayName: { type: 'string' },
          kind: { type: 'string', enum: ['image', 'video', 'trace', 'context', 'other'] },
          source: { type: 'string', enum: ['report', 'folder'] },
          mtime: { type: 'integer', nullable: true },
          timestamp: { type: 'string', nullable: true },
          size: { type: 'integer', nullable: true },
          reportId: { type: 'string', nullable: true },
          reportTimestamp: { type: 'string', nullable: true },
          testId: { type: 'string', nullable: true },
          project: { type: 'string', nullable: true },
          status: { type: 'string', enum: ['passed', 'failed', 'error'], nullable: true },
          evidenceSource: { type: 'string', enum: ['capture', 'failure-artifact'], nullable: true },
          captureName: { type: 'string', nullable: true },
          contentType: { type: 'string', nullable: true },
          assetPath: { type: 'string', nullable: true },
          width: { type: 'integer', nullable: true },
          height: { type: 'integer', nullable: true },
          url: { type: 'string' },
          downloadUrl: { type: 'string' },
        },
      },
      EvidenceGalleryResponse: {
        type: 'object',
        properties: {
          configured: { type: 'boolean' },
          folder: { type: 'string' },
          folderMissing: { type: 'boolean' },
          images: {
            type: 'array',
            description: 'Compatibilidad con la vista legacy de imágenes de carpeta.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                mtime: { type: 'integer' },
                size: { type: 'integer' },
              },
            },
          },
          items: { type: 'array', items: { $ref: '#/components/schemas/EvidenceItem' } },
          counts: {
            type: 'object',
            properties: {
              total: { type: 'integer' },
              folder: { type: 'integer' },
              reports: { type: 'integer' },
            },
          },
        },
      },
      EvidenceIntegrity: {
        type: 'object',
        description: 'Incidencias de capturas declaradas y no generadas o imágenes inválidas.',
        properties: {
          issues: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['missing-screenshot', 'invalid-image'] },
                testId: { type: 'string', nullable: true },
                name: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
          missingScreenshots: { type: 'array', items: { type: 'object' } },
          invalidImages: { type: 'array', items: { type: 'object' } },
        },
      },
      TestCollection: {
        type: 'object',
        properties: {
          timestamp: { type: 'string', nullable: true },
          files: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
          total: { type: 'integer' },
          projects: { type: 'array', items: { type: 'string' } },
          errorFiles: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  },
  security: [{ ProfileId: [] }],
  paths: {
    '/api/health': {
      get: {
        tags: ['Health'],
        summary: 'Liveness del proceso (healthcheck de Docker)',
        description: 'Responde sin X-Profile-Id y sin acceder al filesystem; solo confirma que el proceso atiende HTTP.',
        security: [],
        responses: {
          200: {
            description: 'Proceso atendiendo peticiones',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthStatus' } } },
          },
        },
      },
    },
    '/api/health/detail': {
      get: {
        tags: ['Health'],
        summary: 'Readiness con checks críticos e informativos',
        description:
          'Responde 200 cuando los checks críticos pasan (`status` `ok` o `degraded`) y 503 si falla alguno (`unhealthy`). ' +
          'Los checks informativos y `not_configured` nunca cambian el código de respuesta. ' +
          'Acepta `X-Profile-Id` de forma opcional para elegir el perfil inspeccionado; un id inexistente se ignora y se usa el activo.',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: {
            description: 'Críticos disponibles; `status` `ok` o `degraded`',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthDetail' } } },
          },
          503: {
            description: 'Fallo crítico; `status` `unhealthy`',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthDetail' } } },
          },
        },
      },
    },
    '/api/profile-admin': {
      get: {
        tags: ['Profile Admin'],
        summary: 'Listar perfiles y perfil activo',
        security: [],
        responses: {
          200: {
            description: 'Perfiles disponibles',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    activeProfileId: { type: 'string' },
                    profiles: { type: 'array', items: { $ref: '#/components/schemas/Profile' } },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        tags: ['Profile Admin'],
        summary: 'Crear perfil (avatar obligatorio)',
        description: 'BREAKING: sin `avatar` válido responde 400. El avatar se persiste con el perfil.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'avatar'],
                properties: {
                  name: { type: 'string' },
                  avatar: { $ref: '#/components/schemas/ProfileAvatar' },
                  testDataSource: { type: 'string', description: 'Modo de datos de prueba (opcional)' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Perfil creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Profile' } } } },
          400: { description: 'Falta `name` o `avatar`, o el avatar es inválido', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/api/profile-admin/{id}/rename': {
      patch: {
        tags: ['Profile Admin'],
        summary: 'Renombrar perfil',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdPath' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
            },
          },
        },
        responses: { 200: { description: 'OK' }, 400: { description: 'Error' } },
      },
    },
    '/api/profile-admin/{id}/duplicate': {
      post: {
        tags: ['Profile Admin'],
        summary: 'Duplicar perfil',
        description: 'Sin `avatar` explícito, el duplicado hereda el avatar del perfil de origen.',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdPath' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string' },
                  avatar: { $ref: '#/components/schemas/ProfileAvatar' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Perfil duplicado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Profile' } } } },
          400: { description: 'Error de validación o perfil no encontrado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/api/profile-admin/{id}/activate': {
      patch: {
        tags: ['Profile Admin'],
        summary: 'Activar perfil',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdPath' }],
        responses: { 200: { description: 'Perfil activado' }, 404: { description: 'No encontrado' } },
      },
    },
    '/api/profile-admin/{id}': {
      patch: {
        tags: ['Profile Admin'],
        summary: 'Actualizar nombre y/o avatar del perfil',
        description: 'Se requiere al menos `name` o `avatar`; la actualización del índice es atómica. `PATCH /{id}/rename` sigue disponible por compatibilidad y conserva el avatar.',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdPath' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                minProperties: 1,
                properties: {
                  name: { type: 'string', minLength: 1 },
                  avatar: { $ref: '#/components/schemas/ProfileAvatar' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Perfil actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Profile' } } } },
          400: { description: 'Validación fallida', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          404: { description: 'Perfil no encontrado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
      delete: {
        tags: ['Profile Admin'],
        summary: 'Eliminar perfil',
        security: [],
        parameters: [{ $ref: '#/components/parameters/ProfileIdPath' }],
        responses: { 200: { description: 'Eliminado' }, 409: { description: 'Conflicto (último perfil o en ejecución)' } },
      },
    },

    '/api/system/updates': {
      get: {
        tags: ['System'],
        summary: 'Consultar actualizaciones disponibles',
        security: [],
        responses: { 200: { description: 'Estado de actualizaciones' } },
      },
    },
    '/api/system/update': {
      post: {
        tags: ['System'],
        summary: 'Ejecutar actualización del sistema/repos',
        security: [],
        responses: { 200: { description: 'Resultado de actualización' }, 401: { description: 'No autorizado (token)' } },
      },
    },
    '/api/system/update-log': {
      get: {
        tags: ['System'],
        summary: 'Consultar la bitácora persistida de eventos del sistema',
        security: [],
        parameters: [
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
            description: 'Cantidad de eventos más recientes a devolver (1–500).',
          },
        ],
        responses: {
          200: { description: 'Entradas de la bitácora, total y disponibilidad' },
          500: { description: 'No se pudo leer la bitácora' },
        },
      },
      delete: {
        tags: ['System'],
        summary: 'Limpiar la bitácora persistida de eventos del sistema',
        security: [],
        parameters: [
          {
            name: 'x-update-token',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Debe coincidir con UPDATE_TOKEN.',
          },
        ],
        responses: {
          200: { description: 'Bitácora eliminada ({ success, cleared })' },
          401: { description: 'Token inválido' },
          503: { description: 'Función deshabilitada (falta UPDATE_TOKEN)' },
        },
      },
    },

    '/api/config': {
      get: {
        tags: ['Config'],
        summary: 'Obtener configuración del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Configuración', content: { 'application/json': { schema: { $ref: '#/components/schemas/Config' } } } },
        },
      },
      post: {
        tags: ['Config'],
        summary: 'Guardar configuración del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Config' } } },
        },
        responses: { 200: { description: 'Configuración guardada' }, 400: { description: 'Error de validación' } },
      },
    },
    '/api/config/validate': {
      post: {
        tags: ['Config'],
        summary: 'Validar rutas/configuración del proyecto',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Resultado de validación' } },
      },
    },
    '/api/config/browse': {
      get: {
        tags: ['Config'],
        summary: 'Abrir diálogo nativo para seleccionar carpeta/archivo',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'type', in: 'query', schema: { type: 'string', enum: ['folder', 'file'] } },
          { name: 'path', in: 'query', schema: { type: 'string' }, description: 'Ruta inicial sugerida' },
        ],
        responses: { 200: { description: 'Ruta seleccionada o cancelación' } },
      },
    },
    '/api/config/detect-env': {
      get: {
        tags: ['Config'],
        summary: 'Detectar archivo .env en el proyecto configurado',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Resultado de detección' } },
      },
    },

    '/api/features': {
      get: {
        tags: ['Features'],
        summary: 'Obtener feature flags del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Features del perfil' } },
      },
      post: {
        tags: ['Features'],
        summary: 'Actualizar feature flags del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
        responses: { 200: { description: 'Features actualizadas' } },
      },
    },

    '/api/tests/cached': {
      get: {
        tags: ['Tests'],
        summary: 'Obtener catálogo cacheado (memoria/disco)',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Catálogo', content: { 'application/json': { schema: { $ref: '#/components/schemas/TestCollection' } } } },
        },
      },
    },
    '/api/tests/collect': {
      get: {
        tags: ['Tests'],
        summary: 'Recolectar catálogo de tests con Playwright (--list)',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Catálogo actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/TestCollection' } } } },
          400: { description: 'Proyecto no configurado' },
          500: { description: 'Error de colección' },
        },
      },
    },
    '/api/tests/run': {
      post: {
        tags: ['Tests'],
        summary: 'Iniciar ejecución de tests',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['testIds'],
                properties: {
                  testIds: { type: 'array', items: { type: 'string' } },
                  profileName: { type: 'string', description: 'Nombre de entorno guardado (entornos.json)' },
                  envFile: { type: 'string', description: 'Archivo .env relativo al proyecto' },
                  useDocker: { type: 'boolean' },
                  params: { type: 'object', additionalProperties: { type: 'string' } },
                  paramsByTest: { type: 'object', additionalProperties: { type: 'object', additionalProperties: { type: 'string' } } },
                  project: { type: 'string', description: 'Playwright project' },
                  grep: { type: 'string' },
                  workers: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Ejecución iniciada' },
          400: { description: 'Solicitud inválida' },
          409: { description: 'Ya hay una ejecución en curso' },
          500: { description: 'Error al iniciar' },
        },
      },
    },
    '/api/tests/abort': {
      post: {
        tags: ['Tests'],
        summary: 'Abortar ejecución en curso',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Abort solicitado' } },
      },
    },
    '/api/tests/status': {
      get: {
        tags: ['Tests'],
        summary: 'Estado de ejecución del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Estado', content: { 'application/json': { schema: { type: 'object', properties: { running: { type: 'boolean' } } } } } },
        },
      },
    },
    '/api/tests/file': {
      get: {
        tags: ['Tests'],
        summary: 'Leer archivo del proyecto configurado',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'name', in: 'query', required: true, schema: { type: 'string' }, description: 'Ruta relativa al projectPath' },
        ],
        responses: { 200: { description: 'Contenido del archivo' }, 400: { description: 'Solicitud inválida' }, 403: { description: 'Acceso denegado' }, 404: { description: 'No encontrado' } },
      },
      post: {
        tags: ['Tests'],
        summary: 'Guardar contenido de archivo del proyecto',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'content'],
                properties: { name: { type: 'string' }, content: { type: 'string' } },
              },
            },
          },
        },
        responses: { 200: { description: 'Archivo guardado' }, 400: { description: 'Solicitud inválida' }, 403: { description: 'Acceso denegado' }, 404: { description: 'No encontrado' } },
      },
    },

    '/api/env/files': {
      get: { tags: ['Env'], summary: 'Listar archivos .env del proyecto', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Lista de archivos' } } },
    },
    '/api/env': {
      get: {
        tags: ['Env'],
        summary: 'Leer variables de un archivo .env',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'file', in: 'query', schema: { type: 'string' }, description: 'Nombre/ruta de archivo .env (según implementación)' },
        ],
        responses: { 200: { description: 'Variables' } },
      },
      post: {
        tags: ['Env'],
        summary: 'Guardar variables en un archivo .env',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
        responses: { 200: { description: 'Guardado' } },
      },
    },

    '/api/profiles': {
      get: { tags: ['Entornos'], summary: 'Listar entornos guardados del perfil', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Entornos' } } },
    },
    '/api/profiles/{name}': {
      post: {
        tags: ['Entornos'],
        summary: 'Crear/guardar entorno',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/EntornoNamePath' }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
        responses: { 200: { description: 'Guardado' } },
      },
      delete: {
        tags: ['Entornos'],
        summary: 'Eliminar entorno',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/EntornoNamePath' }],
        responses: { 200: { description: 'Eliminado' } },
      },
    },
    '/api/profiles/{name}/rename': {
      patch: {
        tags: ['Entornos'],
        summary: 'Renombrar entorno',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/EntornoNamePath' }],
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { newName: { type: 'string' }, name: { type: 'string' } }, additionalProperties: true } } } },
        responses: { 200: { description: 'Renombrado' } },
      },
    },

    '/api/reports': {
      get: { tags: ['Reports'], summary: 'Listar reportes del perfil', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Lista de reportes' } } },
    },
    '/api/reports/analytics': {
      get: { tags: ['Reports'], summary: 'Obtener analítica agregada de reportes', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Analítica' } } },
    },
    '/api/reports/analytics/export': {
      get: { tags: ['Reports'], summary: 'Exportar payload normalizado de analítica para PDF', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Payload de exportación analítica' } } },
    },
    '/api/reports/{id}': {
      get: { tags: ['Reports'], summary: 'Obtener detalle de un reporte', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ReportIdPath' }], responses: { 200: { description: 'Reporte' }, 404: { description: 'No encontrado' } } },
      delete: { tags: ['Reports'], summary: 'Eliminar reporte', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ReportIdPath' }], responses: { 200: { description: 'Eliminado' } } },
    },
    '/api/reports/{id}/export': {
      get: { tags: ['Reports'], summary: 'Exportar payload normalizado de corrida para PDF', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ReportIdPath' }], responses: { 200: { description: 'Payload de exportación de corrida' }, 404: { description: 'No encontrado' } } },
    },
    '/api/reports/{id}/download/json': {
      get: { tags: ['Reports'], summary: 'Descargar reporte en JSON', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ReportIdPath' }], responses: { 200: { description: 'Archivo JSON' } } },
    },
    '/api/reports/{id}/download/html': {
      get: { tags: ['Reports'], summary: 'Descargar/exportar reporte en HTML', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ReportIdPath' }], responses: { 200: { description: 'Archivo/HTML' } } },
    },

    '/api/automation/config': {
      get: { tags: ['Automation'], summary: 'Obtener configuración de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Configuración' } } },
      post: { tags: ['Automation'], summary: 'Guardar configuración de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Guardado' } } },
    },
    '/api/automation/check': {
      get: { tags: ['Automation'], summary: 'Comprobar herramientas/estado de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Resultado de chequeos' } } },
    },
    '/api/automation/status': {
      get: { tags: ['Automation'], summary: 'Estado de operaciones de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Estado' } } },
    },
    '/api/automation/install': {
      post: { tags: ['Automation'], summary: 'Instalar dependencias/entorno de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Operación iniciada/resultado' } } },
    },
    '/api/automation/update': {
      post: { tags: ['Automation'], summary: 'Actualizar repositorio/proyecto de automatización', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Operación iniciada/resultado' } } },
    },
    '/api/automation/branches': {
      get: { tags: ['Automation'], summary: 'Listar ramas del repositorio configurado', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Ramas' } } },
    },

    '/api/schedules': {
      get: { tags: ['Schedules'], summary: 'Listar schedules del perfil', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Schedules' } } },
      post: { tags: ['Schedules'], summary: 'Crear schedule', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Creado' } } },
    },
    '/api/schedules/{id}': {
      put: { tags: ['Schedules'], summary: 'Actualizar schedule', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ScheduleIdPath' }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Actualizado' } } },
      delete: { tags: ['Schedules'], summary: 'Eliminar schedule', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ScheduleIdPath' }], responses: { 200: { description: 'Eliminado' } } },
    },
    '/api/schedules/{id}/toggle': {
      patch: { tags: ['Schedules'], summary: 'Activar/desactivar schedule', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ScheduleIdPath' }], responses: { 200: { description: 'Actualizado' } } },
    },
    '/api/schedules/{id}/run': {
      post: { tags: ['Schedules'], summary: 'Ejecutar schedule manualmente', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/ScheduleIdPath' }], responses: { 200: { description: 'Ejecución disparada' } } },
    },

    '/api/docker/check': {
      get: { tags: ['Docker'], summary: 'Comprobar disponibilidad de Docker', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Estado Docker' } } },
    },
    '/api/docker/status': {
      get: { tags: ['Docker'], summary: 'Estado del entorno/grid Docker', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Estado' } } },
    },
    '/api/docker/containers': {
      get: { tags: ['Docker'], summary: 'Listar contenedores', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Contenedores' } } },
    },
    '/api/docker/run': {
      post: { tags: ['Docker'], summary: 'Iniciar/ejecutar entorno Docker', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Resultado' } } },
    },
    '/api/docker/stop': {
      post: { tags: ['Docker'], summary: 'Detener entorno Docker', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Resultado' } } },
    },

    '/api/txtdata': {
      get: { tags: ['TxtData'], summary: 'Obtener datos TXT', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Datos' } } },
    },

    '/api/jsondata/tree': {
      get: { tags: ['JsonData'], summary: 'Obtener árbol de datos JSON', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Árbol' } } },
    },
    '/api/jsondata/file': {
      get: { tags: ['JsonData'], summary: 'Leer archivo JSON de datos', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { name: 'path', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'Contenido' } } },
      post: { tags: ['JsonData'], summary: 'Guardar archivo JSON de datos', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } }, responses: { 200: { description: 'Guardado' } } },
    },
    '/api/jsondata/snapshots': {
      get: { tags: ['JsonData'], summary: 'Listar snapshots', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }], responses: { 200: { description: 'Snapshots' } } },
    },
    '/api/jsondata/snapshots/{name}': {
      post: { tags: ['JsonData'], summary: 'Crear snapshot', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/EntornoNamePath' }], responses: { 200: { description: 'Creado' } } },
      delete: { tags: ['JsonData'], summary: 'Eliminar snapshot', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { $ref: '#/components/parameters/EntornoNamePath' }], responses: { 200: { description: 'Eliminado' } } },
    },

    '/api/errors/images': {
      get: {
        tags: ['Errors'],
        summary: 'Listar evidencias publicadas (capturas de tests pasados/fallidos y artefactos de fallo)',
        description: 'Une adjuntos de reportes con la carpeta configurada en errorImagesPath. Los campos status, evidenceSource, captureName, width y height pueden ser null en evidencia legacy.',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: {
            description: 'Galería de evidencias',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/EvidenceGalleryResponse' } } },
          },
        },
      },
    },
    '/api/errors/image': {
      get: { tags: ['Errors'], summary: 'Obtener imagen de error', parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }, { name: 'path', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'Imagen/binario' }, 404: { description: 'No encontrada' } } },
    },

    '/api/runtime/apps/status': {
      get: {
        tags: ['Runtime Apps'],
        summary: 'Snapshot de readiness de apps bajo prueba',
        description: 'No dispara start/stop ni ejecución Playwright. Respuesta pública sin env/tokens/secretos.',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Snapshot', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsSnapshot' } } } } },
      },
    },
    '/api/runtime/apps/check': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Comprobar ahora todas las apps del perfil',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: { 200: { description: 'Snapshot actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsSnapshot' } } } } },
      },
    },
    '/api/runtime/apps/check/{id}': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Comprobar ahora una app',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Snapshot actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsSnapshot' } } } },
          400: { description: 'id inválido' },
          404: { description: 'App no encontrada' },
        },
      },
    },
    '/api/runtime/apps/start-all': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Iniciar todas las apps configuradas',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Resultados por id', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
          500: { description: 'Fallo parcial o total', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
        },
      },
    },
    '/api/runtime/apps/stop-all': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Detener todas las apps gestionadas por RunLab',
        parameters: [{ $ref: '#/components/parameters/ProfileIdHeader' }],
        responses: {
          200: { description: 'Resultados por id', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
          500: { description: 'Fallo parcial o total', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
        },
      },
    },
    '/api/runtime/apps/{id}/start': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Iniciar una app gestionada',
        description: 'Sólo inicia apps configuradas; no arranca por polling. start-all/start requieren permiso según política producto.',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Iniciada o ya saludable', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
          400: { description: 'id inválido' },
          403: { description: 'Auto-start bloqueado en producción' },
          404: { description: 'App no encontrada' },
          409: { description: 'En ejecución, arranque en curso, no gestionada o remota sin visibilidad' },
          500: { description: 'Error al iniciar', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
        },
      },
    },
    '/api/runtime/apps/{id}/stop': {
      post: {
        tags: ['Runtime Apps'],
        summary: 'Detener una app gestionada por RunLab',
        description: 'No detiene procesos externos; responde conflicto/no-op si managed=false.',
        parameters: [
          { $ref: '#/components/parameters/ProfileIdHeader' },
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Detenida', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
          400: { description: 'id inválido' },
          404: { description: 'App no encontrada' },
          409: { description: 'No gestionada por RunLab' },
          500: { description: 'Error al detener', content: { 'application/json': { schema: { $ref: '#/components/schemas/RuntimeAppsActionResult' } } } },
        },
      },
    },
  },
};

module.exports = spec;
