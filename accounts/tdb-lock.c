// Local read barrier for Samba's standalone TDB backend. The only protocol
// bytes are readiness and release. Database contents never leave via this fd.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>
#include <sys/stat.h>
#include <string.h>
#include <tdb.h>
static int same(struct tdb_context *db,const char *name){
    struct stat a,b;
    return !fstat(tdb_fd(db),&a)&&!lstat(name,&b)&&S_ISREG(b.st_mode)&&b.st_nlink==1&&
           a.st_dev==b.st_dev&&a.st_ino==b.st_ino;
}
int main(int argc,char **argv){
    alarm(4); // also bound the lifetime if the parent or reader dies
    if(argc<2||argc>65||chdir("/var/lib/samba"))return 1;
    struct tdb_context *db[65];
    for(int i=1;i<argc;i++){
        char *s=argv[i];
        if(!strncmp(s,"private/",8))s+=8;
        if(strchr(s,'/')||strlen(s)<5||strcmp(s+strlen(s)-4,".tdb"))return 2;
        // libtdb disables its locking API on O_RDONLY. No create, truncate,
        // NOLOCK, or raw writes. Only this accounts-side helper opens O_RDWR.
        db[i]=tdb_open(argv[i],0,TDB_DEFAULT,O_RDWR|O_NOFOLLOW,0);
        if(!db[i]||(tdb_get_flags(db[i])&TDB_NOLOCK)||
           tdb_lockall_read_nonblock(db[i])||!same(db[i],argv[i]))return 3;
    }
    for(int i=1;i<argc;i++)if(tdb_check(db[i],NULL,NULL))return 4;
    char ack;
    if(write(1,"R",1)!=1||read(0,&ack,1)!=1||ack!='Y')return 5;
    for(int i=1;i<argc;i++)if(!same(db[i],argv[i]))return 6;
    for(int i=argc-1;i>=1;i--)if(tdb_unlockall_read(db[i])||tdb_close(db[i]))return 7;
    return 0;
}
