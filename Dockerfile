FROM node:26-slim
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
RUN mkdir data && chown node:node data
USER node
ENV DB_PATH=/app/data/fogueira.db
VOLUME /app/data
EXPOSE 3000
CMD ["node", "server/index.js"]
