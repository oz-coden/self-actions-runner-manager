FROM node:24-bookworm-slim
WORKDIR /app
COPY service.mjs boot.sh ./
USER node
CMD ["node","service.mjs"]
