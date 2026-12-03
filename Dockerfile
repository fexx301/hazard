# Hazard demo server (Risk Terminal UI + API + embedded oracle and ENS CCIP-Read gateway) for Fly.io
FROM node:24-slim
WORKDIR /srv/hazard
COPY shared ./shared
COPY app ./app
WORKDIR /srv/hazard/app
RUN npm ci --no-audit --no-fund && npm run web:build && npm cache clean --force
# set after install so dev tooling (tsx) is installed
ENV NODE_ENV=production \
    HOME=/data/home \
    HAZARD_DATA_DIR=/data/agents \
    HAZARD_MONITOR_DATA_DIR=/data/monitor \
    PORT=4103
EXPOSE 4103
CMD ["sh", "deploy/start.sh"]
