FROM node:24-bookworm-slim
WORKDIR /app
COPY service.mjs boot.sh ./
# The deployment stages files under umask 077. Only these public files need to be readable.
RUN chmod 0644 /app/service.mjs /app/boot.sh
USER node
CMD ["node","service.mjs"]
