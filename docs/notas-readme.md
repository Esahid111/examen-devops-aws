# Notas para el README (borrador vivo)
- Repo: GitHub privado, monorepo. Costo: filtrar pipelines por carpeta.
- Puertos: ALB 80 (Internet); tareas 3000 solo desde SG del ALB; Lambda sin SG; 443 pendiente (requiere dominio y ACM).
- ECR inmutable, tag = SHA del commit. Fargate 256/512. Subredes publicas sin NAT. Sin task role.
- Lambda nodejs26.x (verificado). Health: /ecs/health y /lambda/health con url-rewrite.
- Reglas del listener: 5 /ecs/health -> ECS (rewrite /health); 6 /lambda/health -> Lambda (rewrite /health); 10 /api/clientes*,/api/productos*,/api/info* -> ECS; 20 /api/pedidos*,/api/reportes* -> Lambda; default 404. /health sin prefijo = 404 (decision consciente).
- Problemas: DEPLOY_REF oculto (no aplicado); campo build fijo; 502 por statusDescription (linea 66) -> adaptador; SSO no disponible -> usuario IAM; CSV de clave borrado antes del commit; Git Bash (rutas, paginador, variables).
- Pendiente: capturas, pipeline, respuesta dev/qa/prod, nota de costos.
