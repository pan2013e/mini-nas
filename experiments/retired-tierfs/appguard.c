// Static entrypoint for template applications. Docker must bind an already
// mounted TierFS subtree. Never start a workload on an empty fallback folder.
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/sysmacros.h>
#include <sys/vfs.h>
#define FUSE_SUPER_MAGIC 0x65735546

static int ready(const char *target,const char *dev,const char *mode) {
    struct stat st;
    struct statfs fs;
    struct statvfs v;
    char actual[64];
    if (stat(target,&st) || !S_ISDIR(st.st_mode) || statfs(target,&fs) ||
        fs.f_type!=FUSE_SUPER_MAGIC || statvfs(target,&v)) return 0;
    snprintf(actual,sizeof actual,"%u:%u",major(st.st_dev),minor(st.st_dev));
    if (strcmp(dev,actual) || !!(v.f_flag & ST_RDONLY)!=(!strcmp(mode,"ro"))) return 0;
    FILE *in=fopen("/proc/self/mountinfo","r");
    if (!in) return 0;
    char *line=NULL;
    size_t cap=0;
    int n=0,ok=0;
    while (getline(&line,&cap,in)>0) {
        char path[256],opts[256];
        if (sscanf(line,"%*s %*s %*s %*s %255s %255s",path,opts)!=2 || strcmp(path,target)) continue;
        n++;
        ok=strstr(line," - fuse.tierfs TierFS ") && strstr(opts,",noexec") &&
           strstr(opts,",nodev") && strstr(opts,",nosuid");
    }
    free(line);
    fclose(in);
    return n==1 && ok && !access(target,R_OK|X_OK|(!strcmp(mode,"rw")?W_OK:0));
}

int main(int argc,char **argv) {
    int i=1;
    for (; i<argc && strcmp(argv[i],"--"); i+=3)
        if (i+2>=argc || !ready(argv[i],argv[i+1],argv[i+2])) {
            fputs("nas-storage mount not ready\n",stderr);
            return 78;
        }
    if (i==1 || i+1>=argc) return 78;
    umask(0007);
    execvp(argv[i+1],argv+i+1);
    perror("application entrypoint");
    return 127;
}
