FROM python:3.12-slim
LABEL org.opencontainers.image.title="Cubicle Hotel" \
      org.opencontainers.image.description="Workspace reservation app with an interactive floor plan" \
      org.opencontainers.image.source="https://github.com/mfwadejr/casa_mordor"
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PORT=8080 DB_PATH=/data/reservations.db TZ=America/New_York
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/* \
 && useradd -r -u 10001 -U app && mkdir -p /data && chown app:app /data
# pypdf fills the official GSA Optional Form 108 (Daily Vehicle Use Record) without altering it
# openpyxl writes the monthly fuel and mileage report as an Excel workbook
RUN pip install --no-cache-dir "pypdf>=5,<7" "openpyxl>=3.1,<4"
WORKDIR /app
COPY app/ /app/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
# Make the code readable by the non-root user regardless of host file permissions
RUN chmod -R a+rX /app && chmod 755 /usr/local/bin/entrypoint.sh
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/api/health')"
# entrypoint fixes /data ownership as root, then drops to the "app" user
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["python", "server.py"]
