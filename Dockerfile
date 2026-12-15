# Runs autocab-listener.mjs as an always-on service (Railway).
# The Worker and the website do not use this: they deploy with wrangler.
FROM node:24-alpine
WORKDIR /app
COPY autocab-listener.mjs .
CMD ["node", "autocab-listener.mjs"]
