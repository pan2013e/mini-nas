// Read-only ATA SMART for an external physical disk selected by diskutil.
// No device files, ATA writes, enabling SMART, or self-test commands.
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/IOCFPlugIn.h>
#include <IOKit/storage/ata/ATASMARTLib.h>
#include <CommonCrypto/CommonDigest.h>
#include <stdio.h>
#include <string.h>

#define CHECK(expr) do { if (!(expr)) return 1; } while (0)
int main(int argc, char **argv) {
    CHECK(argc == 2 && !strncmp(argv[1], "disk", 4) && argv[1][4] &&
          strspn(argv[1]+4, "0123456789") == strlen(argv[1]+4));
    io_service_t obj = IOServiceGetMatchingService(kIOMainPortDefault,
        IOBSDNameMatching(kIOMainPortDefault, 0, argv[1]));
    CHECK(obj);
    io_service_t smart = 0;
    for (int i=0; obj && i<10; ++i) {
        CFTypeRef capable = IORegistryEntryCreateCFProperty(obj, CFSTR("SMART Capable"),NULL,0);
        if (capable == kCFBooleanTrue) { smart = obj; CFRelease(capable); break; }
        if (capable) CFRelease(capable);
        io_service_t parent = 0;
        IORegistryEntryGetParentEntry(obj,kIOServicePlane,&parent);
        IOObjectRelease(obj);
        obj=parent;
    }
    CHECK(smart);
    IOCFPlugInInterface **plugin=NULL;
    IOATASMARTInterface **iface=NULL;
    SInt32 score=0;
    CHECK(!IOCreatePlugInInterfaceForService(smart,kIOATASMARTUserClientTypeID,
            kIOCFPlugInInterfaceID,&plugin,&score) && plugin);
    CHECK(!(*plugin)->QueryInterface(plugin,CFUUIDGetUUIDBytes(kIOATASMARTInterfaceID),
            (LPVOID*)&iface) && iface);
    unsigned char id[512]={0}, digest[CC_SHA256_DIGEST_LENGTH];
    UInt32 size=0;
    CHECK(!(*iface)->GetATAIdentifyData(iface,id,sizeof(id),&size) && size==512);
    unsigned sum=0;
    for (int i=0;i<512;i++) sum+=id[i];
    CHECK(id[510]!=0xa5 || sum%256==0);
    int identity=0;
    for(int i=20;i<40;i++) identity |= id[i]>32 && id[i]<127;
    CHECK(identity);
    CC_SHA256(id+20,74,digest);
    ATASMARTData data={0};
    CHECK(!(*iface)->SMARTReadData(iface,&data) && !(*iface)->SMARTValidateReadData(iface,&data));
    Boolean failing=false;
    int status=(*iface)->SMARTReturnStatus(iface,&failing);
    printf("{\"key\":\"");
    for (int i=0;i<12;i++) printf("%02x",digest[i]);
    printf("\",\"model\":\"");
    for (int i=0;i<40;i++) {
        int c=id[54+(i^1)];
        if (c>=32 && c<127 && c!='"' && c!='\\') putchar(c);
    }
    printf("\",\"failing\":%s",status?"null":(failing?"true":"false"));
    for (int i=0;i<30;i++) {
        const UInt8 *a=&data.vendorSpecific1[2+12*i];
        if (!(a[0]==5 || a[0]==9 || a[0]==194 || (a[0]>=197 && a[0]<=199))) continue;
        unsigned long long raw=0;
        for (int j=5;j>=0;j--) raw=raw*256+a[5+j];
        if(a[0]==194) { if(a[5]>110) continue; raw=a[5]; }
        printf(",\"%u\":%llu",a[0],raw);
    }
    puts("}");
    (*iface)->Release(iface);
    IODestroyPlugInInterface(plugin);
    IOObjectRelease(smart);
    return 0;
}
