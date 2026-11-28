FROM node:22-alpine
WORKDIR /app
COPY package.json server.mjs ./
ENV HOST=0.0.0.0 DATA_DIR=/data
# A new named volume copies this folder's owner, so the node user can write to it.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
