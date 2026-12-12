FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./server.mjs
RUN mkdir -p /var/lib/bigfish && chown -R node:node /var/lib/bigfish
ENV NODE_ENV=production
ENV CHECKPOINT_DIR=/var/lib/bigfish
EXPOSE 8788
USER node
CMD ["node", "server.mjs"]
