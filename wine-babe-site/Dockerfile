FROM caddy:2.9-alpine
RUN apk add --no-cache python3 py3-pip tzdata \
 && pip3 install --break-system-packages --no-cache-dir maxminddb tzfpy
COPY Caddyfile /etc/caddy/Caddyfile
COPY analytics.py /analytics.py
COPY download-geo.py /download-geo.py
COPY entrypoint.sh /entrypoint.sh
COPY index.html scanner.html styles.css site.js /usr/share/caddy/
COPY images /usr/share/caddy/images
RUN python3 /download-geo.py && rm /download-geo.py && chmod +x /entrypoint.sh
EXPOSE 8080
CMD ["/entrypoint.sh"]
