// SPDX-License-Identifier: GPL-3.0-or-later
// Samba compares full path strings before invoking renameat. Preserve
// the original leaf but let its normal name resolver recover an APFS
// parent spelling before that comparison.
#include "han.h"
static bool possible_alias(const char *n)
{
    const unsigned char *p=(const unsigned char *)n;
    while(*p) {
        if(*p<128){p++;continue;}
        if((*p&0xf0)!=0xe0 || (p[1]&0xc0)!=0x80 || (p[2]&0xc0)!=0x80)return true;
        unsigned cp=((p[0]&15)<<12)|((p[1]&63)<<6)|(p[2]&63);
        if(cp<0x3400 || cp>0x9fff || han_aliases[cp-0x3400])return true;
        p+=3;
    }
    return false;
}

static bool directory_alias_at(const files_struct *parent,const char *name,
                               char actual[256])
{
    size_t n=strlen(name);
    if (!n || n>=256 || !possible_alias(name) || strpbrk(name,"/:*?\\<>|\"") ||
        name[n-1]=='.' || name[n-1]==' ') return false;
    int fd=openat(fsp_get_pathref_fd(parent),".",O_DIRECTORY|O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    if (fd<0) return false;
    memcpy(actual,name,n+1);
    int rc=ioctl(fd,TN_DIRECTORY,actual);
    close(fd);
    return rc==TN_DIRECTORY_ALIAS && actual[0] && memchr(actual,0,256) &&
           !strpbrk(actual,"/:*?\\<>|\"") && strcmp(actual,".") && strcmp(actual,"..") &&
           strcmp(actual,name);
}

// Detect only proven aliases of regular data. Never compare names using a
// lossy fold and never turn an I/O failure into a positive result.
static bool alternate_read(const files_struct *parent,const char *leaf)
{
    char name[256]={0};
    size_t n=strlen(leaf);
    if (!parent || !n || n>=sizeof name || !possible_alias(leaf))return false;
    int fd=openat(fsp_get_pathref_fd(parent),".",O_DIRECTORY|O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    if(fd<0)return false;
    memcpy(name,leaf,n);
    int r=ioctl(fd,TN_FILE_ALIAS,name);
    close(fd);
    return r==TN_FILE_MATCH;
}
