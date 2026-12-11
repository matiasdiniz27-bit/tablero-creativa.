# Escucha social automática · guía de instalación

El robot de escucha vive en Google Apps Script, un servicio gratuito de Google. Una vez instalado trabaja solo, aunque nadie tenga el tablero abierto.

- Cada 3 horas busca menciones de cada cliente activo, las valora con Gemini y las carga en la solapa **Menciones**.
- Todos los días a las 7 escribe el **resumen del día anterior**.
- Todos los lunes a las 8 escribe el **informe de la semana**.
- Todos los días a las 6.40 arma la **Agenda Mar del Plata** con las novedades políticas de la ciudad y un informe por cliente. Después vuelve cada tres horas, hasta la noche, para sumar las noticias del día.

La instalación lleva unos 15 minutos y se hace una sola vez. Hay que hacerla con **la misma cuenta de Google que creó el proyecto de Firebase** del tablero.

---

## Parte 1 · Lo básico (gratis)

Con esta parte ya funcionan diarios, revistas, medios digitales, YouTube y los comentarios de YouTube.

### Paso 1 · Crear el proyecto del robot

1. Entrá a [Google Apps Script](https://script.google.com) con la cuenta dueña de Firebase.
2. Tocá **Nuevo proyecto**.
3. Arriba a la izquierda, donde dice "Proyecto sin título", escribí **Escucha Creativa**.

### Paso 2 · Pegar el código

1. En el menú de la izquierda tocá el engranaje **Configuración del proyecto**.
2. Tildá **Mostrar el archivo de manifiesto "appsscript.json" en el editor**.
3. Volvé al editor con el ícono **< >** de la izquierda.
4. Abrí el archivo **appsscript.json**, borrá todo y pegá el contenido del archivo [appsscript.json](appsscript.json) de esta carpeta.
5. Abrí el archivo **Código.gs**, borrá todo y pegá el contenido del archivo [robot.gs](robot.gs) de esta carpeta.
6. Tocá el ícono del disquete para guardar.

> Para copiar un archivo desde GitHub, abrilo y tocá el botón de copiar que aparece arriba a la derecha del código.

### Paso 3 · Cargar la clave de Gemini

Gemini es la inteligencia artificial que lee cada mención, decide si es positiva, neutra o negativa y escribe los resúmenes.

1. Entrá a [Google AI Studio](https://aistudio.google.com/app/apikey) y tocá **Crear clave de API**. Copiala.
2. En Apps Script, volvé a **Configuración del proyecto**.
3. Bajá hasta **Propiedades de la secuencia de comandos** y tocá **Agregar propiedad**.
4. En **Propiedad** escribí `GEMINI_KEY` y en **Valor** pegá la clave.
5. Tocá **Guardar propiedades de la secuencia de comandos**.

### Paso 4 · Encender el robot

1. Volvé al editor. Arriba, al lado de **Ejecutar**, elegí la función **instalar** en la lista.
2. Tocá **Ejecutar**.
3. Google pide permiso. Tocá **Revisar permisos** y elegí tu cuenta.
4. Si aparece "Google no verificó esta app", tocá **Configuración avanzada** y después **Ir a Escucha Creativa**. Es normal, porque el robot es tuyo y no está publicado.
5. Tocá **Permitir**.

Abajo aparece el registro. Tiene que decir que la clave de Gemini está cargada y listar los clientes con escucha activa.

### Paso 5 · Probar sin esperar

Elegí la función **probarAhora** y tocá **Ejecutar**. En uno o dos minutos van a aparecer menciones nuevas en el tablero, marcadas como **Escucha automática**.

### Paso 6 · Revisar el tablero

En la solapa **Menciones** de cada cliente

- Completá el **Radar de búsqueda**. El robot usa esos términos. Si el nombre del cliente se confunde con otra persona, agregá palabras de contexto (ciudad, cargo, partido) o palabras para excluir.
- En **Escucha automática** vas a ver el estado de cada fuente. Con **Configurar** podés pausar la escucha de un cliente.

---

## Parte 2 · Facebook e Instagram propios (gratis)

Lee los comentarios que dejan en las páginas del cliente. Necesita que la cuenta tenga rol de administrador en esas páginas.

1. Entrá a [Meta for Developers](https://developers.facebook.com/apps) y creá una app de tipo **Empresa**.
2. En el [Explorador de la API Graph](https://developers.facebook.com/tools/explorer) elegí esa app y pedí un token de usuario con los permisos `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `instagram_basic` e `instagram_manage_comments`.
3. Pasá ese token a uno de larga duración con el [Depurador de tokens](https://developers.facebook.com/tools/debug/accesstoken) tocando **Ampliar token de acceso**.
4. En Apps Script agregá la propiedad `META_TOKEN` con ese token.
5. Para cada cliente, en el tablero, **Menciones › Escucha automática › Configurar**, cargá
   - el **id de la página de Facebook**, que aparece en la página, sección **Información › Transparencia de la página**;
   - el **id de la cuenta de Instagram**, que se obtiene en el Explorador con la consulta `me/accounts?fields=instagram_business_account`.

El token de larga duración vence a los 60 días. El tablero muestra la fuente en rojo cuando vence, y se renueva repitiendo los pasos 2 a 4.

---

## Parte 3 · X (pago)

1. Contratá un plan de la [API de X](https://developer.x.com) que incluya búsqueda reciente. Consultá el precio vigente antes de contratar.
2. Copiá el **Bearer Token** de tu app.
3. En Apps Script agregá la propiedad `X_BEARER` con ese token.

---

## Parte 4 · TikTok y redes de terceros (pago por uso)

Facebook, Instagram y TikTok no permiten buscar publicaciones de terceros con sus herramientas oficiales. Para eso se usa un servicio externo. El robot ya viene preparado para [Apify](https://apify.com), que cobra según lo que se usa y trae un crédito mensual gratis.

1. Creá una cuenta en Apify.
2. Copiá tu token desde **Settings › Integrations**.
3. En Apps Script agregá la propiedad `APIFY_TOKEN`.

Por defecto busca videos de TikTok. Para sumar búsquedas de Facebook o Instagram de terceros hay que elegir los "actores" de Apify que se van a usar. Pedímelo cuando quieras activarlo y lo configuramos juntos.

---

## Parte 5 · Agenda Mar del Plata (gratis)

Todos los días cerca de las 6.40 el robot lee el Concejo Deliberante, el Boletín Oficial municipal en SIBOM y los medios de la ciudad (La Tecla Mar del Plata, La Capital, 0223, Qué Digital, El Marplatense, Punto Noticias, Mi8, Letra P y La Política Online). Guarda enseguida todo lo político que encuentra, aunque Gemini esté saturado, y después lo valora con Gemini para cada cliente que sigue la agenda de Mar del Plata y lo carga en la sección **Agenda Mar del Plata** del tablero. Cerca de las 7.45 deja un informe diario completo por cliente en borrador, más uno de lectura general, con los temas del día, cómo los trató cada medio, qué conviene hacer y la lista de notas con su enlace. Los lunes cerca de las 8.20 suma el informe semanal. Durante el día vuelve a pasar cada tres horas, hasta la noche, para sumar las noticias que se van publicando.

1. Pegá la versión nueva de [robot.gs](robot.gs) en **Código.gs**, como se explica más abajo en "Cómo actualizar el robot".
2. Elegí la función **instalarAgenda** y tocá **Ejecutar**. Agrega solo las tareas de la agenda (la lectura de la mañana, la ronda cada tres horas, el informe diario y el semanal) sin tocar las otras. Si Google pide permisos de nuevo, aceptalos igual que la primera vez.
3. En el tablero, entrá a cada cliente que tenga que recibir la agenda, **Resumen › Editar**, y en **Agenda local que sigue** elegí **Mar del Plata**. Completá **Ejes sobre los que opina**, **Temas a evitar** y **Aliados y adversarios**. Con eso Gemini arma la lectura de cada novedad para ese cliente.
4. Para que lea el Boletín Oficial, entrá a [SIBOM](https://sibom.slyt.gba.gob.ar/), buscá **General Pueyrredon** y copiá la dirección de esa página. En Apps Script, **Configuración del proyecto › Propiedades de la secuencia de comandos › Agregar propiedad**. En **Propiedad** escribí `SIBOM_URL` y en **Valor** pegá la dirección. Guardá.
5. Elegí la función **probarAgenda** y tocá **Ejecutar** para cargar la primera tanda sin esperar a mañana. El registro dice cuántas notas leyó, cuántas guardó y qué fuente falló.

Para escribir el informe sin esperar, ejecutá **probarInforme**. Para el semanal, **probarSemanal**.

Para ver qué fuentes responden, ejecutá **diagnosticoAgenda**. El registro muestra cada medio, si se leyó por su feed propio o por Google Noticias y cuántas notas políticas encontró. También prueba si Gemini responde, cuántas novedades hay guardadas en Firestore y qué clientes siguen la agenda.

Para sumar más fuentes, en el tablero entrá a **Agenda Mar del Plata › Fuentes** y completá **Sumar una fuente**. El robot la lee desde la corrida siguiente, sin tocar Apps Script.

Las novedades y los informes se guardan en Firestore, en las colecciones **mdpAgenda** y **mdpInformes**. Si tus reglas de seguridad nombran colección por colección, sumá esas dos con la misma condición que usan las demás. Si tienen una regla general para todos los documentos, no hace falta tocar nada.

Nada llega al cliente sin pasar por el equipo. Cada informe se revisa en el tablero, se edita si hace falta, se aprueba y se marca como enviado.

---

## Parte 6 · Mapa de poder (gratis)

El robot lee las notas que ya analizó la Agenda Mar del Plata y saca los actores de la ciudad que aparecen (concejales, funcionarios, gremios, cámaras, clubes, sociedades de fomento, iglesias). También propone alianzas y conflictos entre ellos. Todo lo que encuentra queda como sugerencia hasta que el equipo lo aprueba en el tablero.

1. Pegá la versión nueva de `robot.gs` en Código.gs y guardá.
2. En el menú de funciones elegí `instalarPoder` y tocá Ejecutar. Crea solo la tarea del mapa de poder, que corre todos los días cerca de las 9.10. Las demás tareas quedan como están.
3. Elegí `sembrarPoder` y tocá Ejecutar. Lee las notas de los últimos 30 días. Si el registro dice que quedaron notas sin leer, ejecutala otra vez y sigue desde donde quedó.
4. En el tablero entrá a Mapa de poder, solapa Por revisar. Aprobá los actores que sirven, descartá los que no y uní los repetidos con "Es el mismo que…".
5. En la ficha de cada actor marcá si es aliado, neutral o adversario de cada cliente y confirmá los vínculos que sugiere el robot.

El robot nunca cambia lo que carga el equipo. No toca relaciones, notas ni datos editados, no vuelve a crear un actor descartado y respeta las uniones.

### Actualización · influencia, matriz, alertas y uniones sin perder vínculos

1. Abrí **Código.gs**, borrá todo, pegá la versión nueva de [robot.gs](robot.gs) y guardá con el ícono del disquete.
2. En el menú de funciones elegí `repararUniones` y tocá Ejecutar. Pasa al actor que quedó los vínculos de las uniones que hiciste antes de esta versión. El registro dice cuántos movió. Se puede ejecutar las veces que quieras, la segunda vez dice que no había nada para reparar.
3. No hace falta volver a instalar tareas ni cargar claves. Desde ahora el robot también repara las uniones solo, al empezar cada búsqueda diaria.
4. En el tablero, la influencia (alta, media o baja) se carga en la ficha de cada actor. La solapa **Matriz** cruza esa influencia con la relación con el cliente elegido. Las alertas del mapa aparecen en **Hoy**.

El robot nunca escribe la influencia. Es un dato que pone solo el equipo.

## Si aparece un error de Gemini

El robot ya no se frena cuando Gemini falla. Guarda las menciones que encontró, las marca como **Sin valorar todavía** y las valora solo en la corrida siguiente. El tablero muestra un aviso amarillo con el motivo.

Para ver el motivo exacto, ejecutá la función **diagnostico** y mirá el registro.

- **Dice 429 o quota (cuota).** El plan gratuito de Gemini llegó a su límite. Si es por minuto, se libera solo en un rato. Si es por día, se libera al día siguiente. Mientras tanto el robot usa un modelo de respaldo con más cuota gratis. Para no depender del límite gratuito, activá la facturación en tu proyecto de [Google AI Studio](https://aistudio.google.com).
- **Dice 503 u overloaded.** Los servidores de Google estaban saturados. Se resuelve solo.
- **Dice que la clave no es válida.** Volvé a copiar la clave en la propiedad `GEMINI_KEY`, sin espacios al principio ni al final.
- **La clave de Gemini es la misma que usa Análisis y redacción.** Las dos partes comparten la cuota. Si usan mucho la redacción, conviene crear una clave aparte para el robot.

Para elegir otro modelo, agregá la propiedad `GEMINI_MODELO` con el nombre del modelo, por ejemplo `gemini-flash-lite-latest`.

## Cómo actualizar el robot

Cuando haya una versión nueva de [robot.gs](robot.gs), abrí **Código.gs** en Apps Script, borrá todo, pegá el contenido nuevo y guardá. No hace falta volver a instalar ni a cargar las claves.

## Preguntas frecuentes

**¿Cuánto cuesta?** Las partes 1 y 2 son gratis. Gemini tiene un uso gratuito diario que alcanza para varios clientes. Con la clave gratuita Google puede usar lo que se envía para mejorar sus modelos. Son publicaciones públicas, pero si querés evitarlo activá la facturación en tu proyecto de Google AI Studio.

**¿Puede borrar o cambiar lo que cargó el equipo?** No. El robot solo agrega menciones nuevas. Si una mención ya existe, no la toca.

**¿Qué pasa si una fuente falla?** Las demás siguen funcionando. El tablero muestra esa fuente en rojo con el motivo.

**¿Cómo lo apago?** En Apps Script, menú **Activadores** (el reloj de la izquierda), borrá los tres activadores. Para pausar un solo cliente usá **Configurar** en el tablero.

**¿Cómo veo qué hizo?** En Apps Script, menú **Ejecuciones**, aparece cada corrida con su registro.
