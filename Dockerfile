FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PORT=8080 DB_PATH=/data/reservations.db TZ=America/New_York
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/* \
 && useradd -r -u 10001 app && mkdir -p /data && chown app /data
WORKDIR /app
COPY app/ /app/
# Make the code readable by the non-root user regardless of host file permissions
RUN chmod -R a+rX /app
USER app
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/api/health')"
CMD ["python", "server.py"]
