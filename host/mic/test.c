// Exercise the built HAL bundle in this process. Never opens an audio device.
#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CFPlugInCOM.h>
#include <assert.h>
#include <dlfcn.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  assert(argc == 2);
  void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!lib) {
    fprintf(stderr, "%s\n", dlerror());
    return 1;
  }
  void *(*factory)(CFAllocatorRef, CFUUIDRef) = dlsym(lib, "MiniMicFactory");
  assert(factory);
  AudioServerPlugInDriverRef d = factory(NULL, kAudioServerPlugInTypeUUID);
  assert(d && *d);
  void *q = NULL;
  assert(
      !(*d)->QueryInterface(
          d, CFUUIDGetUUIDBytes(kAudioServerPlugInDriverInterfaceUUID), &q) &&
      q == d);
  AudioServerPlugInHostInterface host = {0};
  assert(!(*d)->Initialize(d, &host));
  AudioObjectPropertyAddress a = {kAudioPlugInPropertyDeviceList,
                                  kAudioObjectPropertyScopeGlobal, 0};
  UInt32 devices[2], size = 0;
  assert(!(*d)->GetPropertyData(d, 1, 0, &a, 0, NULL, sizeof devices, &size,
                                devices) &&
         size == 8);
  for (int i = 0; i < 2; i++) {
    UInt32 id = devices[i], value = 2;
    a.mScope = kAudioObjectPropertyScopeGlobal;
    a.mSelector = kAudioDevicePropertyIsHidden;
    assert(!(*d)->GetPropertyData(d, id, 0, &a, 0, NULL, 4, &size, &value) &&
           value == i);
    a.mScope =
        i ? kAudioObjectPropertyScopeOutput : kAudioObjectPropertyScopeInput;
    a.mSelector = kAudioDevicePropertyDeviceCanBeDefaultDevice;
    assert(!(*d)->GetPropertyData(d, id, 0, &a, 0, NULL, 4, &size, &value) &&
           value == !i);
    a.mSelector = kAudioDevicePropertyStreams;
    assert(!(*d)->GetPropertyData(d, id, 0, &a, 0, NULL, 4, &size, &value) &&
           value == id + 2);
    assert(!(*d)->StartIO(d, id, i));
    Float64 sample;
    UInt64 when, seed;
    assert(!(*d)->GetZeroTimeStamp(d, id, i, &sample, &when, &seed) &&
           sample >= 0 && when > 0 && seed > 0);
  }
  AudioServerPlugInIOCycleInfo cycle = {0};
  float sent[512], got[512];
  for (int n = 0; n < 256; n++) {
    for (int i = 0; i < 512; i++)
      sent[i] = 0.15 * sin((i + 512 * n) * 0.05);
    cycle.mOutputTime.mSampleTime = n * 512;
    cycle.mInputTime.mSampleTime = n * 512 + 2048;
    assert(!(*d)->DoIOOperation(d, 3, 5, 1,
                                kAudioServerPlugInIOOperationWriteMix, 512,
                                &cycle, sent, NULL));
    assert(!(*d)->DoIOOperation(d, 2, 4, 0,
                                kAudioServerPlugInIOOperationReadInput, 512,
                                &cycle, got, NULL));
    assert(!memcmp(sent, got, sizeof got));
  }
  assert(!(*d)->StopIO(d, 3, 1));
  assert(!(*d)->DoIOOperation(d, 2, 4, 0,
                              kAudioServerPlugInIOOperationReadInput, 512,
                              &cycle, got, NULL));
  for (int i = 0; i < 512; i++)
    assert(!got[i]);
  assert(!(*d)->StopIO(d, 2, 0));
  (*d)->Release(d);
  puts("MiniMic: factory, clock, device roles, 131072 samples and silence "
       "passed");
  return 0;
}
