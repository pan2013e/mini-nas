// Conservative filename projection. Drop unsupported characters and marks,
// retaining ASCII and common Han after canonical decomposition. Collisions
// only send more lookups back to Samba. Do not use for identity or ACLs.
#include "fold-table.h"
static unsigned hint_key(unsigned cp){
    if(cp<128)return cp>='a'&&cp<='z'?cp-32:cp;
    if(cp>=0x3400&&cp<=0x9fff)return cp;
    size_t lo=0,hi=sizeof exceptions/sizeof exceptions[0];
    while(lo<hi){
        size_t mid=lo+(hi-lo)/2;
        if(cp==exceptions[mid].cp)return exceptions[mid].key;
        if(cp<exceptions[mid].cp)hi=mid;
        else lo=mid+1;
    }
    return 0;
}

// Invalid, overlong, truncated or surrogate encodings never prove absence.
static int hint_next(const unsigned char **cursor){
    const unsigned char *p=*cursor;
    unsigned ch=*p++,n=0,min=0;
    if(ch<128){*cursor=p;return (int)ch;}
    if(ch>=0xc2&&ch<=0xdf){n=1;min=128;ch&=31;}
    else if(ch>=0xe0&&ch<=0xef){n=2;min=0x800;ch&=15;}
    else if(ch>=0xf0&&ch<=0xf4){n=3;min=0x10000;ch&=7;}
    else return -1;
    while(n--){
        unsigned next=*p++;
        if((next&0xc0)!=0x80)return -1;
        ch=ch*64+(next&63);
    }
    if(ch<min||ch>0x10ffff||(ch>=0xd800&&ch<=0xdfff))return -1;
    *cursor=p;
    return (int)ch;
}
