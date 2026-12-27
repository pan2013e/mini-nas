FROM tierfs-test:native
COPY tierfs /tierfs
COPY soak.py /soak.py
ENTRYPOINT ["python3","-Bu","/soak.py"]
