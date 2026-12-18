FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

WORKDIR /app
COPY ./ /app

RUN apk add --no-cache curl \
    && npm ci

CMD ["npm", "run", "start"]
