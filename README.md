# Examen práctico DevOps — CI/CD en AWS (ECS Fargate + Lambda)

**Autor:** Ernesto Sahid Castañeda González
**Región:** `us-east-2` (Ohio)
**URL pública del ALB:** `http://examen-alb-1314795811.us-east-2.elb.amazonaws.com` (solo HTTP, ver "Opcionales")

> **Estado de la entrega (borrar esta caja al terminar).** Todo lo marcado como **[PENDIENTE]** a lo largo del documento aún no está hecho o verificado.
>
> | Requisito | Estado |
> |---|---|
> | Repositorio y justificación | Hecho |
> | CodeBuild + pipeline de `app-ecs` | Hecho (build y deploy exitosos) |
> | CodeBuild + pipeline de `app-lambda` | Hecho (build y deploy exitosos) |
> | Disparo automático y filtro por carpeta | Hecho en ambos pipelines (ver sección 7) |
> | ECS Fargate, Lambda, ALB, enrutamiento | Hecho |
> | Capturas de evidencia | Hecho (sección 9) |

---

## 1. Arquitectura

```
                          Internet
                             |  HTTP :80
                             v
                  +----------------------+
                  |  ALB  "examen-alb"   |   SG examen-alb-sg: 80 desde 0.0.0.0/0
                  |  Listener :80        |   Accion por defecto: 404 fijo
                  +----------+-----------+
                             |  reglas evaluadas por prioridad
   +-------------------------+--------------------------+
   |                                                    |
   |  5   /ecs/health  (rewrite -> /health)             |  6   /lambda/health (rewrite -> /health)
   |  10  /api/clientes*  /api/productos*  /api/info*   |  20  /api/pedidos*  /api/reportes*
   v                                                    v
 Target group "examen-ecs-tg"                      Target group "examen-lambda-tg"
 (tipo ip, puerto 3000, health /health)            (tipo lambda, health /health)
   |                                                    |
   v                                                    v
 ECS Fargate - service app-ecs-svc                 Lambda app-lambda
 SG examen-ecs-sg: 3000 solo desde SG del ALB      handler alb-adapter.handler (nodejs26.x)
```

**Flujo de CI/CD (por servicio, monorepo con filtro por carpeta):**

```
git push (main) --> GitHub --> CodePipeline (V2, trigger por ruta de archivos)
                                 |-- Source : CodeConnections (conexion examen-github)
                                 |-- Build  : CodeBuild -> buildspec.yml
                                 |-- Deploy : acción del servicio
   app-ecs   : ruta app-ecs/**   -> build docker, push a ECR (tag = SHA), imagedefinitions.json -> deploy ECS
   app-lambda: ruta app-lambda/** -> empaqueta index.mjs + alb-adapter.mjs + package.json -> deploy Lambda (codigo + version nueva)
```

---

## 2. Decisiones y justificación

### Repositorio: GitHub + monorepo
- **Git (GitHub privado) en vez de CodeCommit.** Permite Pull Requests y protección de ramas, necesarios para la estrategia de ramas (`desarrollo` → `qa` → `prod`), y se integra con CodePipeline mediante una conexión (CodeConnections).
- **Monorepo** (`app-ecs/`, `app-lambda/`, `infra/`, `docs/`): un solo lugar para revisar y un README único. El costo es que cada pipeline debe dispararse solo con cambios de su carpeta; se resuelve con el filtro de rutas de los pipelines tipo V2 (`app-ecs/**`).

### Cómputo y red
- **Fargate** (0.25 vCPU, 0.5 GB, 1 tarea): sin servidores que administrar y el menor costo posible.
- **VPC por defecto con subredes públicas** y IP pública en la tarea: evita un NAT Gateway (cobra por hora). La seguridad la da el security group, no la ocultación de la subred.
- **Lambda detrás del ALB** (target group tipo `lambda`): mantiene un solo punto de entrada, como pide el enunciado.

### Imágenes
- **ECR inmutable** (`IMMUTABLE`) con `scanOnPush`. El tag es el **SHA corto del commit**, así un tag siempre apunta a la misma imagen y el rollback es confiable. Por eso no se usa `latest`.

### Health checks (tres niveles distintos)
| Nivel | Quién lo usa | Dónde se define |
|---|---|---|
| `HEALTHCHECK` del Dockerfile | Solo Docker (ECS lo ignora) | `app-ecs/Dockerfile` |
| `healthCheck` de la task definition | ECS, para reemplazar tareas | `infra/ecs/task-definition.json` |
| Health check del target group | El ALB, para enrutar tráfico | Target group (`/health`) |

### `/health` distinguible
Las dos apps responden en `/health`, y una regla por ruta no puede distinguirlas. Se usan **prefijos con reescritura de URL en el ALB**: `/ecs/health` y `/lambda/health` se reescriben a `/health` antes de llegar al destino. Las apps no se enteran del prefijo, así que no hizo falta `BASE_PATH` ni tocar su código. `GET /health` sin prefijo devuelve 404 (decisión consciente).

---

## 3. Enrutamiento

| Prioridad | Condición (ruta) | Destino | Reescritura |
|---|---|---|---|
| 5 | `/ecs/health` | ECS (`examen-ecs-tg`) | `/health` |
| 6 | `/lambda/health` | Lambda (`examen-lambda-tg`) | `/health` |
| 10 | `/api/clientes*`, `/api/productos*`, `/api/info*` | ECS | ninguna |
| 20 | `/api/pedidos*`, `/api/reportes*` | Lambda | ninguna |
| por defecto | todo lo demás | respuesta fija 404 | n/a |

Los comodines (`*`) cubren también `/{id}` (por ejemplo `/api/clientes/1`).

---

## 4. Puertos y security groups

| Recurso | Puerto | Origen permitido | Por qué |
|---|---|---|---|
| `examen-alb-sg` (ALB) | 80/TCP | `0.0.0.0/0` | Puerta de entrada pública |
| `examen-alb-sg` (ALB) | 443/TCP | **cerrado** | HTTPS requiere certificado ACM y un dominio propio (ver "Opcionales") |
| `examen-ecs-sg` (tareas) | 3000/TCP | **solo el SG `examen-alb-sg`** | Nadie llega a las tareas sin pasar por el ALB |
| Lambda | n/a | n/a | Se invoca por API, no por red; el permiso de invocación se limita al target group |

La regla de las tareas referencia el *security group* de origen y no un rango de IPs, así sigue válida si cambian las IPs del ALB.

---

## 5. Pasos para reproducir el despliegue

Requisitos: AWS CLI v2, Docker, Git y `gh`, con un perfil de AWS CLI configurado en `us-east-2`. En Git Bash se usa `export MSYS_NO_PATHCONV=1` y `export AWS_PAGER=""`. Los valores `<ACCOUNT_ID>` se sustituyen por el ID de cuenta; los JSON de `infra/` contienen el de este despliegue.

```bash
export AWS_PROFILE=examen AWS_DEFAULT_REGION=us-east-2 AWS_PAGER="" MSYS_NO_PATHCONV=1
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REGISTRY=$ACCOUNT_ID.dkr.ecr.us-east-2.amazonaws.com
```

### 5.1 Repositorio
```bash
git init -b main      # con .gitignore y .gitattributes (eol=lf) ANTES del primer add
git add . && git commit -m "Estructura inicial"
gh repo create examen-devops-aws --private --source=. --remote=origin --push
```

### 5.2 Red y security groups (VPC por defecto)
```bash
VPC_ID=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query "Vpcs[0].VpcId" --output text)
SUBNETS=$(aws ec2 describe-subnets --filters Name=default-for-az,Values=true --query "Subnets[].SubnetId" --output text)

ALB_SG=$(aws ec2 create-security-group --group-name examen-alb-sg --description "ALB: HTTP desde Internet" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr 0.0.0.0/0

ECS_SG=$(aws ec2 create-security-group --group-name examen-ecs-sg --description "Tareas ECS: solo desde el ALB" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $ECS_SG --protocol tcp --port 3000 --source-group $ALB_SG
```

### 5.3 ECR e imagen inicial
```bash
aws ecr create-repository --repository-name app-ecs --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true
TAG=$(git rev-parse --short HEAD)
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY
docker build --build-arg BUILD_ID=$TAG -t $REGISTRY/app-ecs:$TAG ./app-ecs
docker run -d --rm --name prueba -p 3000:3000 $REGISTRY/app-ecs:$TAG && curl localhost:3000/health; docker stop prueba
docker push $REGISTRY/app-ecs:$TAG
```

### 5.4 ECS: rol, logs, cluster y task definition
```bash
aws iam create-role --role-name examen-ecs-execution-role --assume-role-policy-document file://infra/iam/ecs-tasks-trust.json
aws iam attach-role-policy --role-name examen-ecs-execution-role --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws logs create-log-group --log-group-name /ecs/app-ecs
aws logs put-retention-policy --log-group-name /ecs/app-ecs --retention-in-days 7
aws ecs create-cluster --cluster-name examen-cluster
aws ecs register-task-definition --cli-input-json file://infra/ecs/task-definition.json   # editar la imagen/tag si hace falta
```

### 5.5 ALB, target group ECS, listener y reglas de ECS
```bash
ECS_TG=$(aws elbv2 create-target-group --name examen-ecs-tg --protocol HTTP --port 3000 --vpc-id $VPC_ID --target-type ip --health-check-path /health --health-check-interval-seconds 15 --healthy-threshold-count 2 --query "TargetGroups[0].TargetGroupArn" --output text)
ALB_ARN=$(aws elbv2 create-load-balancer --name examen-alb --type application --scheme internet-facing --subnets $SUBNETS --security-groups $ALB_SG --query "LoadBalancers[0].LoadBalancerArn" --output text)
LISTENER_ARN=$(aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 --default-actions 'Type=fixed-response,FixedResponseConfig={StatusCode=404,ContentType=text/plain,MessageBody=NotFound}' --query "Listeners[0].ListenerArn" --output text)

aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 10 \
  --conditions '[{"Field":"path-pattern","Values":["/api/clientes*","/api/productos*","/api/info*"]}]' \
  --actions "Type=forward,TargetGroupArn=$ECS_TG"
aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 5 \
  --conditions '[{"Field":"path-pattern","Values":["/ecs/health"]}]' --actions "Type=forward,TargetGroupArn=$ECS_TG" \
  --transforms '[{"Type":"url-rewrite","UrlRewriteConfig":{"Rewrites":[{"Regex":"^/ecs/health$","Replace":"/health"}]}}]'
```

### 5.6 Service de ECS
```bash
SUBNETS_CSV=$(echo $SUBNETS | tr ' ' ',')
aws ecs create-service --cluster examen-cluster --service-name app-ecs-svc --task-definition app-ecs:1 --desired-count 1 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS_CSV],securityGroups=[$ECS_SG],assignPublicIp=ENABLED}" \
  --load-balancers "targetGroupArn=$ECS_TG,containerName=app-ecs,containerPort=3000" --health-check-grace-period-seconds 30
```

### 5.7 Lambda
```bash
aws iam create-role --role-name examen-lambda-role --assume-role-policy-document file://infra/iam/lambda-trust.json
aws iam attach-role-policy --role-name examen-lambda-role --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
powershell.exe -Command "Compress-Archive -Path app-lambda/index.mjs, app-lambda/alb-adapter.mjs, app-lambda/package.json -DestinationPath lambda.zip -Force"
aws lambda create-function --function-name app-lambda --runtime nodejs26.x --handler alb-adapter.handler \
  --role arn:aws:iam::$ACCOUNT_ID:role/examen-lambda-role --zip-file fileb://lambda.zip --timeout 10 --memory-size 128 --environment "Variables={APP_ENV=dev}"

LAMBDA_ARN=$(aws lambda get-function --function-name app-lambda --query "Configuration.FunctionArn" --output text)
LAMBDA_TG=$(aws elbv2 create-target-group --name examen-lambda-tg --target-type lambda --query "TargetGroups[0].TargetGroupArn" --output text)
aws lambda add-permission --function-name app-lambda --statement-id alb-invoke --action lambda:InvokeFunction --principal elasticloadbalancing.amazonaws.com --source-arn $LAMBDA_TG
aws elbv2 register-targets --target-group-arn $LAMBDA_TG --targets Id=$LAMBDA_ARN
aws elbv2 modify-target-group --target-group-arn $LAMBDA_TG --health-check-enabled --health-check-path /health

aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 20 \
  --conditions '[{"Field":"path-pattern","Values":["/api/pedidos*","/api/reportes*"]}]' --actions "Type=forward,TargetGroupArn=$LAMBDA_TG"
aws elbv2 create-rule --listener-arn $LISTENER_ARN --priority 6 \
  --conditions '[{"Field":"path-pattern","Values":["/lambda/health"]}]' --actions "Type=forward,TargetGroupArn=$LAMBDA_TG" \
  --transforms '[{"Type":"url-rewrite","UrlRewriteConfig":{"Rewrites":[{"Regex":"^/lambda/health$","Replace":"/health"}]}}]'
```

### 5.8 CI/CD de `app-ecs`
```bash
BUCKET=examen-pipeline-artifacts-$ACCOUNT_ID
aws s3api create-bucket --bucket $BUCKET --region us-east-2 --create-bucket-configuration LocationConstraint=us-east-2

# Rol de CodeBuild (mínimo privilegio) y proyecto
aws iam create-role --role-name examen-codebuild-app-ecs-role --assume-role-policy-document file://infra/iam/codebuild-trust.json
aws iam put-role-policy --role-name examen-codebuild-app-ecs-role --policy-name app-ecs-build --policy-document file://infra/iam/codebuild-app-ecs-policy.json
aws logs create-log-group --log-group-name /codebuild/app-ecs
aws logs put-retention-policy --log-group-name /codebuild/app-ecs --retention-in-days 7
aws codebuild create-project --name app-ecs-build \
  --source '{"type":"CODEPIPELINE","buildspec":"app-ecs/buildspec.yml"}' --artifacts '{"type":"CODEPIPELINE"}' \
  --environment '{"type":"LINUX_CONTAINER","image":"aws/codebuild/amazonlinux-x86_64-standard:5.0","computeType":"BUILD_GENERAL1_SMALL","privilegedMode":true}' \
  --service-role arn:aws:iam::$ACCOUNT_ID:role/examen-codebuild-app-ecs-role \
  --logs-config '{"cloudWatchLogs":{"status":"ENABLED","groupName":"/codebuild/app-ecs","streamName":"build"}}'

# Conexión con GitHub: crearla y AUTORIZARLA en la consola (CodePipeline > Configuración > Conexiones)
aws codeconnections create-connection --provider-type GitHub --connection-name examen-github

# Rol del pipeline y pipeline
aws iam create-role --role-name examen-codepipeline-app-ecs-role --assume-role-policy-document file://infra/iam/codepipeline-trust.json
aws iam put-role-policy --role-name examen-codepipeline-app-ecs-role --policy-name app-ecs-pipeline --policy-document file://infra/iam/codepipeline-app-ecs-policy.json
aws codepipeline create-pipeline --cli-input-json file://infra/pipeline-app-ecs.json
```

### 5.9 CI/CD de `app-lambda`
```bash
# CodeBuild: grupo de logs, rol (sin ECR ni Docker) y proyecto
aws logs create-log-group --log-group-name /codebuild/app-lambda
aws logs put-retention-policy --log-group-name /codebuild/app-lambda --retention-in-days 7
aws iam create-role --role-name examen-codebuild-app-lambda-role --assume-role-policy-document file://infra/iam/codebuild-trust.json
aws iam put-role-policy --role-name examen-codebuild-app-lambda-role --policy-name app-lambda-build --policy-document file://infra/iam/codebuild-app-lambda-policy.json
aws codebuild create-project --name app-lambda-build \
  --source '{"type":"CODEPIPELINE","buildspec":"app-lambda/buildspec.yml"}' --artifacts '{"type":"CODEPIPELINE"}' \
  --environment '{"type":"LINUX_CONTAINER","image":"aws/codebuild/amazonlinux-x86_64-standard:5.0","computeType":"BUILD_GENERAL1_SMALL","privilegedMode":false}' \
  --service-role arn:aws:iam::$ACCOUNT_ID:role/examen-codebuild-app-lambda-role \
  --logs-config '{"cloudWatchLogs":{"status":"ENABLED","groupName":"/codebuild/app-lambda","streamName":"build"}}'

# La acción de despliegue a Lambda requiere que la función ya tenga una versión publicada
aws lambda publish-version --function-name app-lambda

# Rol del pipeline y pipeline (reutiliza la conexión examen-github)
aws iam create-role --role-name examen-codepipeline-app-lambda-role --assume-role-policy-document file://infra/iam/codepipeline-trust.json
aws iam put-role-policy --role-name examen-codepipeline-app-lambda-role --policy-name app-lambda-pipeline --policy-document file://infra/iam/codepipeline-app-lambda-policy.json
aws codepipeline create-pipeline --cli-input-json file://infra/pipeline-app-lambda.json
```

---

## 6. Ejemplos `curl`

```bash
ALB=http://examen-alb-1314795811.us-east-2.elb.amazonaws.com

curl $ALB/api/clientes        # ECS      -> [{"id":1,"nombre":"Ana López",...}, ...]
curl $ALB/api/productos       # ECS      -> [{"id":1,"nombre":"Teclado","precio":450}, ...]
curl $ALB/api/pedidos         # Lambda   -> [{"id":1001,"clienteId":1,"total":670.5,"estado":"ENTREGADO"}, ...]
curl $ALB/api/reportes        # Lambda   -> [{"id":"ventas-diarias",...},{"id":"pendientes",...}]
curl $ALB/ecs/health          # ECS      -> {"status":"ok","service":"app-ecs",...,"hostname":"ip-172-31-..."}
curl $ALB/lambda/health       # Lambda   -> {"status":"ok","service":"app-lambda",...,"runtime":"v26.13.1"}
```

Contextos con identificador y `/api/info` (verificados):

```bash
curl $ALB/api/info                       # ECS    -> {"service":"app-ecs","contextos":["/health","/api/clientes","/api/productos","/api/info"],"basePath":"/"}
curl $ALB/api/clientes/1                 # ECS    -> {"id":1,"nombre":"Ana López","email":"ana@example.com"}
curl $ALB/api/productos/1                # ECS    -> {"id":1,"nombre":"Teclado","precio":450}
curl $ALB/api/pedidos/1001               # Lambda -> {"id":1001,"clienteId":1,"total":670.5,"estado":"ENTREGADO"}
curl $ALB/api/reportes/ventas-diarias    # Lambda -> {"id":"ventas-diarias","descripcion":"Ventas del día","total":6320.5}
```

La lista `contextos` de `/api/info` incluye `/health`, pero por el ALB ese contexto se expone con prefijo (`/ecs/health`, ver sección 3).

---

## 7. CI/CD en detalle

### `app-ecs`

- **`app-ecs/buildspec.yml`**: calcula el tag (7 primeros caracteres del commit, recibido como `COMMIT_ID` desde el pipeline), hace login a ECR, **omite build y push si el tag ya existe** (los tags son inmutables), construye con `--build-arg BUILD_ID=<sha>`, publica y genera `imagedefinitions.json` con el `imageUri` de la imagen nueva.
- **Pipeline `app-ecs-pipeline`** (tipo V2): Source (GitHub vía CodeConnections, rama `main`) → Build (`app-ecs-build`) → Deploy (acción ECS sobre `examen-cluster/app-ecs-svc`).
- **Trigger por carpeta:** push a `main` con filtro de rutas `app-ecs/**`. Un cambio en otra carpeta no lanza este pipeline (demostrado, ver "Pruebas del disparo" más abajo).
- **Despliegue:** la acción de ECS registra su propia revisión de la task definition (conserva puerto, logs y variables; solo cambia la imagen) y reemplaza la tarea de forma gradual: la nueva queda `healthy` antes de retirar la anterior (`draining`).
- **Trazabilidad:** el campo `build` que devuelven las apps está fijo en su código (`5230ec53`) y las reglas impiden cambiarlo. La versión desplegada se identifica por el **tag de la imagen (SHA del commit)** y por la revisión de la task definition.
- **Logs de build:** CloudWatch Logs, grupo `/codebuild/app-ecs` (retención 7 días).

### `app-lambda`

- **`app-lambda/buildspec.yml`**: valida que existan `index.mjs` y `alb-adapter.mjs` y entrega esos dos archivos más `package.json` en la **raíz** del artefacto (que es donde Lambda busca el handler). No usa Docker.
- **Pipeline `app-lambda-pipeline`** (tipo V2): Source (misma conexión, filtro de rutas `app-lambda/**`) → Build (`app-lambda-build`, sin modo privilegiado) → Deploy con la **acción nativa de Lambda de CodePipeline**, disponible solo en pipelines V2.
- **Deploy sin alias:** la acción actualiza el código de la función y publica una versión nueva. El target group del ALB apunta a la función sin calificar (`$LATEST`), así que el despliegue no cambia el handler configurado (`alb-adapter.handler`) ni las variables de entorno.
- **Mejora posible para producción:** usar un alias y los despliegues *canary* o lineales que soporta la misma acción, y registrar el alias como destino del ALB.
- **Evidencia de un despliegue real:** tras la ejecución del pipeline, `CodeSha256` es distinto al del zip que se subió a mano, `LastModified` es posterior, y aparecen versiones publicadas por el pipeline (2 y 3; la 1 se publicó a mano porque la acción exige una versión previa).
- **Logs de build:** CloudWatch Logs, grupo `/codebuild/app-lambda` (retención 7 días).

### Pruebas del disparo automático y del filtro por carpeta

Cada fila indica qué archivos tocó el commit y si lanzó cada pipeline.

| Commit | Qué tocó | `app-ecs-pipeline` | `app-lambda-pipeline` |
|---|---|---|---|
| `03ddd0f` | `app-ecs/README.md` | **Se lanzó** (disparo `WebhookV2`) | aún no existía |
| `c9b360b` | `infra/` | No se lanzó | aún no existía |
| `1ed1936` | `app-lambda/buildspec.yml` | No se lanzó | su primera ejecución (al crearse el pipeline) |
| `0b9a36c` | `app-lambda/README.md` | No se lanzó | **Se lanzó** (disparo `WebhookV2`, terminó en `Succeeded`) |
| `c07d932` | `infra/` | No se lanzó | No se lanzó |

Conclusión: un cambio en la carpeta de un servicio despliega **solo ese servicio** y un cambio en cualquier otra carpeta no lanza ninguno. Después de estos cinco commits, `app-ecs-pipeline` tiene exactamente dos ejecuciones: la de creación y la de `03ddd0f`.

---

## 8. IAM y mínimo privilegio

| Rol / permiso | Lo asume | Permisos | Alcance |
|---|---|---|---|
| `examen-ecs-execution-role` | `ecs-tasks` | `AmazonECSTaskExecutionRolePolicy` (administrada) | Bajar la imagen de ECR y escribir logs. Sin *task role*: la app no llama a otros servicios |
| `examen-lambda-role` | `lambda` | `AWSLambdaBasicExecutionRole` | Solo logs |
| Permiso de invocación de la Lambda | `elasticloadbalancing` | `lambda:InvokeFunction` | **Solo** el target group `examen-lambda-tg` (`source-arn`) |
| `examen-codebuild-app-ecs-role` | `codebuild` | `infra/iam/codebuild-app-ecs-policy.json` | Logs de `/codebuild/app-ecs`; ECR **solo** del repo `app-ecs` (`GetAuthorizationToken` no admite restricción); S3 **solo** del bucket de artefactos |
| `examen-codepipeline-app-ecs-role` | `codepipeline` | `infra/iam/codepipeline-app-ecs-policy.json` | Bucket de artefactos; `StartBuild` solo de `app-ecs-build`; `UseConnection` solo de la conexión; ECS solo del service; `PassRole` solo del rol de ejecución |
| `examen-codebuild-app-lambda-role` | `codebuild` | `infra/iam/codebuild-app-lambda-policy.json` | Logs de `/codebuild/app-lambda` y S3 **solo** del bucket de artefactos. Sin ECR: este build no usa Docker |
| `examen-codepipeline-app-lambda-role` | `codepipeline` | `infra/iam/codepipeline-app-lambda-policy.json` | Bucket de artefactos; `StartBuild` solo de `app-lambda-build`; `UseConnection` solo de la conexión; acciones de Lambda solo sobre `app-lambda` y sus versiones; logs solo de `/aws/codepipeline/app-lambda-pipeline` |
| `examen-cli` (operador) | usuario IAM | `AdministratorAccess` | Solo mi terminal. Sin contraseña de consola. Credenciales en `~/.aws`, fuera del repo. **[PENDIENTE: desactivar la clave de acceso al cierre de la evaluación]** |

Ninguna credencial está en el repositorio.

---

## 9. Evidencias

Las capturas están en `docs/capturas/`. Se tapó el ID de cuenta de AWS.

### Obligatorias del enunciado

**Pipeline exitoso (`app-ecs-pipeline`)**

![Pipeline de app-ecs exitoso](docs/capturas/01-pipeline-app-ecs.png)

**Servicio ECS saludable**

![Servicio ECS app-ecs-svc activo con su tarea corriendo](docs/capturas/03-ecs-servicio.png)

**Target group de ECS en `healthy`**

![Target group examen-ecs-tg en healthy](docs/capturas/05-tg-ecs-healthy.png)

**Target group de Lambda en `healthy`**

![Target group examen-lambda-tg en healthy](docs/capturas/06-tg-lambda-healthy.png)

### Complementarias

**CI/CD**

Historial del pipeline de `app-ecs` (una ejecución se lanzó sola por el `push`):

![Historial del pipeline de app-ecs](docs/capturas/02-pipeline-historial.png)

Pipeline de `app-lambda` exitoso:

![Pipeline de app-lambda exitoso](docs/capturas/13-pipeline-app-lambda.png)

Historial del pipeline de `app-lambda` (disparo automático):

![Historial del pipeline de app-lambda](docs/capturas/15-pipeline-lambda-historial.png)

Logs del build en CloudWatch:

![Logs de CodeBuild en CloudWatch](docs/capturas/09-codebuild-logs.png)

Conexión con GitHub disponible:

![Conexion examen-github disponible](docs/capturas/11-conexion-github.png)

**Contenedores**

Imágenes en ECR con tag igual al SHA del commit:

![Imagenes en ECR](docs/capturas/08-ecr-imagenes.png)

Logs del contenedor de ECS en CloudWatch (`/ecs/app-ecs`):

![Logs del contenedor en CloudWatch](docs/capturas/16-logs-contenedor.png)

**Balanceador y red**

Reglas del listener del ALB:

![Reglas del listener del ALB](docs/capturas/07-alb-reglas.png)

Reglas de entrada de los security groups:

![Reglas de entrada de los security groups](docs/capturas/12-sg-reglas.png)

**Lambda**

Configuración (runtime y handler):

![Configuracion de la Lambda](docs/capturas/10-lambda-config.png)

Versiones publicadas:

![Versiones de la Lambda](docs/capturas/14-lambda-versiones.png)

---

## 10. Problemas encontrados y cómo se resolvieron

1. **`502 Bad Gateway` en la Lambda y target `unhealthy`.**
   - *Síntoma:* `/api/pedidos` devolvía 502 y el target group decía "The response from the Lambda function is not in the expected format".
   - *Diagnóstico:* los logs de la Lambda mostraban `status 200`, así que no eran ni permisos ni la lógica. `describe-target-health` dio el motivo.
   - *Causa:* la línea 66 de `index.mjs` arma `statusDescription` como `"200"`; el ALB espera el formato `"200 OK"`.
   - *Solución:* como no se puede cambiar la lógica, se agregó `app-lambda/alb-adapter.mjs`, que llama al handler original y corrige solo ese campo; el handler configurado es `alb-adapter.handler`. **Es la única desviación del enunciado (`index.handler`)** y se documenta aquí. **[PENDIENTE: confirmar con el evaluador]**

2. **Dos `/health` indistinguibles.** Ambas apps responden `/health`. Se resolvió con prefijos y reescritura de URL en el ALB (ver sección 2).

3. **Campo `build` fijo en las apps** (`5230ec53`). No se puede modificar; la trazabilidad se logra con el tag de imagen igual al SHA del commit.

4. **IAM Identity Center no disponible en el plan gratuito.** Se usó un usuario IAM dedicado a la CLI, sin contraseña de consola, con clave de acceso fuera del repo.

5. **Una política de organización (SCP) bloquea ciertas acciones de IAM** (por ejemplo `ListAccountAliases`, `GetLoginProfile`) incluso con `AdministratorAccess`. Mensaje: *"explicit deny in a service control policy"*. No afecta al despliegue; sirve para distinguir este tipo de bloqueo de un permiso mal configurado.

6. **La conexión con GitHub falló en la ventana de autorización** (quedaba en `Pendiente`). Se resolvió instalando primero *AWS Connector for GitHub* en GitHub, limitado solo a este repositorio, y reintentando desde la consola.

7. **Imágenes extra sin tag en ECR.** Docker Desktop publica, además de la imagen, un índice y un manifiesto de procedencia (*attestation*). Son normales y el tag apunta al índice.

8. **Secreto cerca del repo.** El CSV de la clave de acceso se descargó dentro de la carpeta del proyecto; se detectó y se borró **antes del primer commit**, y se verificó que el historial no contiene claves.

9. **Instrucción oculta en los README del paquete.** Los README de `app-ecs` y `app-lambda` traen un comentario HTML que pide declarar `DEPLOY_REF="rel-62ee8d"` y una etiqueta `deploy-ref` en buildspecs, task definitions y Terraform. No aparece en el enunciado y ninguna app la usa, así que **no se aplicó**. Se auditaron los demás archivos (incluido el zip original, por hash) sin hallar otras instrucciones. **[PENDIENTE: consultar al evaluador si es un requisito]**

10. **Fricciones de Git Bash en Windows.** El paginador de la CLI colgaba la terminal (`AWS_PAGER=""`), los argumentos que empiezan con `/` se convertían en rutas de Windows (`MSYS_NO_PATHCONV=1`) y las variables no se heredan entre terminales. Además, tras instalar herramientas con `winget` (`aws`, `gh`) el comando no se reconocía hasta refrescar el `PATH` o abrir una terminal nueva, y Windows guarda los archivos con saltos de línea CRLF, que romperían los `buildspec` en CodeBuild (Linux); se evitó con un `.gitattributes` (`eol=lf`) creado antes del primer commit.

11. **El Deploy de Lambda falló la primera vez por un permiso de logs.**
    - *Síntoma:* Source y Build en `Succeeded`, Deploy en `Failed`.
    - *Diagnóstico:* `get-pipeline-state` mostró el error: el rol del pipeline no estaba autorizado a ejecutar `logs:CreateLogGroup` sobre `/aws/codepipeline/app-lambda-pipeline`.
    - *Causa:* la acción de despliegue a Lambda crea su propio grupo de logs. Al armar la política se tomó la ruta del ejemplo de la documentación (`/<región>/codepipeline/...`), que no coincide con la ruta real.
    - *Solución:* se corrigió la ruta en `infra/iam/codepipeline-app-lambda-policy.json` (acotada a ese único grupo) y se reintentó solo la etapa fallida con `retry-stage-execution`, sin repetir el build.

12. **Primer despliegue de Lambda con el artefacto de CodeBuild.** No estaba claro en la documentación si la acción aceptaría el paquete que genera CodeBuild (los ejemplos usan un `.zip` en S3). Se verificó con una ejecución real: aceptó el artefacto y el código desplegado cambió (`CodeSha256` distinto), con el handler intacto.

13. **`docker info` fallaba: "failed to connect to the docker API".**
    - *Síntoma:* `docker --version` respondía, pero `docker info` mostraba el cliente y un error en la parte del servidor.
    - *Causa:* Docker Desktop estaba cerrado; la CLI estaba instalada, pero el motor no corría.
    - *Solución:* abrir Docker Desktop y comprobar con `docker info --format "{{.ServerVersion}}"` y `docker run --rm hello-world` antes de construir la imagen.

---

## 11. Pregunta: ¿cómo atacaría la liberación en desarrollo, qa y prod?

> Esta sección es una **propuesta de diseño**. Hoy está implementado un solo ambiente (`APP_ENV=dev`) desplegado desde `main`.

**Principios**
- **Construir una vez, promover el mismo artefacto.** Los tags inmutables por SHA ya permiten promover la misma imagen entre ambientes en lugar de reconstruirla.
- **Ambientes aislados**, cada uno con su propio service/función, rutas o host, roles de IAM y variables (`APP_ENV`).
- **Todo cambio entra por Pull Request**; nada se empuja directo a `qa` ni a `prod`.
- **Una persona aprueba antes de producción.**
- **Rollback rápido y probado.**

**Flujo de ramas**
Los cambios nacen en `feature/*`, creadas desde `desarrollo`, y se integran por PR. La liberación avanza por PR: `desarrollo` → `qa` → `prod`.

| Ambiente | Rama | Se dispara con | `APP_ENV` | Aprobación | Protección de rama |
|---|---|---|---|---|---|
| Desarrollo | `desarrollo` | Merge de un PR desde `feature/*` | `dev` | 1 revisor | PR obligatorio, checks de estado |
| QA | `qa` | Merge del PR `desarrollo` → `qa` | `qa` | 1 revisor | PR obligatorio, checks, sin force-push |
| Producción | `prod` | Merge del PR `qa` → `prod` | `prod` | 2 revisores (uno de *CODEOWNERS*) **más** una acción de **aprobación manual** en CodePipeline antes del Deploy | PR obligatorio, checks, sin force-push ni borrado, rama actualizada, restricción de quién puede mergear |

**Qué hace cada pipeline:** el mismo Source → Build → Deploy, parametrizado por ambiente (rama, service, `APP_ENV`). En `qa` y `prod` se añade una prueba de humo (`curl` a `/health` del ambiente) tras el despliegue.

**Rollback**
- ECS: apuntar el service a una revisión anterior de la task definition (se conservan) o relanzar el pipeline con un SHA anterior; además se puede habilitar el *circuit breaker* de despliegues de ECS.
- Lambda: versiones y alias, moviendo el alias a la versión previa.

**Secretos y configuración:** nunca en el repositorio; Secrets Manager o Parameter Store, con variables por ambiente.

**Para producción en un entorno real:** cuentas AWS separadas por ambiente y alarmas de CloudWatch ligadas al despliegue.

---

## 12. Opcionales

| Opcional | Estado |
|---|---|
| Dominio + ACM + HTTPS (80 → 443) | No realizado: requiere un dominio propio. El ALB responde solo por HTTP |
| Puertos: SG con lo mínimo | Hecho (ver sección 4) |
| Contextos incluidos `/{id}` e `/api/info` | Mapeados por comodín y verificados con `curl` (sección 6) |
| Ramas `desarrollo`/`qa`/`prod` y PRs | Propuesta documentada (sección 11); no implementado |
| Terraform y estado remoto | No realizado. La infraestructura se creó con AWS CLI y los JSON de `infra/` documentan IAM, task definition y pipeline |

---

## 13. Operación y costos

- **No destruir la infraestructura** hasta que el evaluador lo indique.
- El ALB y la tarea Fargate cobran por hora mientras existan; se descuentan de los créditos de la cuenta.
- Retención de logs de CloudWatch limitada a 7 días.