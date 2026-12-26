// Mini NAS Microphone. Two one-way virtual devices with a common 48 kHz clock.
// A hidden output receives PCM from the media agent. The input is silent if
// there is no writer. No hardware devices, files, IPC services or network.
#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CFPlugInCOM.h>
#include <mach/mach_time.h>
#include <math.h>
#include <stdatomic.h>
#include <string.h>

enum {
  Plugin = kAudioObjectPlugInObject,
  Mic = 2,
  Feed = 3,
  Record = 4,
  Playback = 5,
  Rate = 48000,
  Period = 16384,
  Capacity = 32768,
  Delay = 2048
};
#define MIC_UID CFSTR("dev.local.mininas.Microphone")
#define FEED_UID CFSTR("dev.local.mininas.Microphone.Feed")
typedef AudioServerPlugInDriverRef Driver;
typedef AudioObjectPropertyAddress Address;
static AudioServerPlugInDriverInterface api;
static AudioServerPlugInDriverInterface *instance = &api;
static atomic_uint refs = 1, users[2];
static atomic_bool enabled[2] = {true, true};
static uint64_t epoch;
static double ticks;
static AudioStreamBasicDescription format = {
    .mSampleRate = Rate,
    .mFormatID = kAudioFormatLinearPCM,
    .mFormatFlags = kAudioFormatFlagsNativeFloatPacked,
    .mBytesPerPacket = 4,
    .mFramesPerPacket = 1,
    .mBytesPerFrame = 4,
    .mChannelsPerFrame = 1,
    .mBitsPerChannel = 32};
static bool device(UInt32 n) { return n == Mic || n == Feed; }
static bool stream(UInt32 n) { return n == Record || n == Playback; }
static bool input(UInt32 n) { return n == Mic || n == Record; }
static bool correctScope(UInt32 n, UInt32 s) {
  return s == kAudioObjectPropertyScopeGlobal ||
         s == (input(n) ? kAudioObjectPropertyScopeInput
                        : kAudioObjectPropertyScopeOutput);
}
__attribute__((visibility("default"))) void *MiniMicFactory(CFAllocatorRef a,
                                                            CFUUIDRef type) {
  return type && CFEqual(type, kAudioServerPlugInTypeUUID) ? &instance : NULL;
}
static ULONG retain(void *d) { return atomic_fetch_add(&refs, 1) + 1; }
static ULONG release(void *d) {
  unsigned n = atomic_load(&refs);
  while (n && !atomic_compare_exchange_weak(&refs, &n, n - 1)) {
  }
  return n ? n - 1 : 0;
}
static HRESULT query(void *d, REFIID uuid, LPVOID *result) {
  if (!result)
    return E_POINTER;
  *result = NULL;
  CFUUIDRef id = CFUUIDCreateFromUUIDBytes(NULL, uuid);
  if (!id)
    return E_NOINTERFACE;
  bool ok = CFEqual(id, IUnknownUUID) ||
            CFEqual(id, kAudioServerPlugInDriverInterfaceUUID);
  CFRelease(id);
  if (!ok)
    return E_NOINTERFACE;
  retain(d);
  *result = &instance;
  return S_OK;
}
static OSStatus initialize(Driver d, AudioServerPlugInHostRef host) {
  mach_timebase_info_data_t info;
  mach_timebase_info(&info);
  ticks = 1.0e9 * info.denom / info.numer / Rate;
  epoch = mach_absolute_time();
  return noErr;
}
static OSStatus create(Driver d, CFDictionaryRef desc,
                       const AudioServerPlugInClientInfo *client,
                       AudioObjectID *id) {
  return kAudioHardwareUnsupportedOperationError;
}
static OSStatus destroy(Driver d, AudioObjectID id) {
  return kAudioHardwareUnsupportedOperationError;
}
static OSStatus client(Driver d, AudioObjectID id,
                       const AudioServerPlugInClientInfo *c) {
  return device(id) ? noErr : kAudioHardwareBadDeviceError;
}
static OSStatus change(Driver d, AudioObjectID id, UInt64 action, void *info) {
  return kAudioHardwareUnsupportedOperationError;
}

// Keep HasProperty, GetPropertyDataSize and GetPropertyData consistent.
static OSStatus readValue(UInt32 id, const Address *a, UInt32 qsize,
                          const void *qual, UInt32 room, UInt32 *written,
                          void *out) {
  if (!a || !written)
    return kAudioHardwareIllegalOperationError;
  *written = 0;
  if (id < Plugin || id > Playback)
    return kAudioHardwareBadObjectError;
  UInt32 sel = a->mSelector, scope = a->mScope;
  UInt32 u = 0;
  CFStringRef str = NULL;
  AudioValueRange rates = {Rate, Rate};
  Float64 hz = Rate;
  AudioStreamRangedDescription ranged = {format, rates};
  UInt32 owned[2] = {Mic, Feed};
  const void *src = &u;
  UInt32 size = sizeof(u);
  switch (sel) {
  case kAudioObjectPropertyBaseClass:
    u = kAudioObjectClassID;
    break;
  case kAudioObjectPropertyClass:
    u = id == Plugin ? kAudioPlugInClassID
        : device(id) ? kAudioDeviceClassID
                     : kAudioStreamClassID;
    break;
  case kAudioObjectPropertyOwner:
    u = id == Plugin ? kAudioObjectUnknown : device(id) ? Plugin : id - 2;
    break;
  case kAudioObjectPropertyName:
    str = id == Plugin ? CFSTR("Mini NAS Audio")
          : input(id)  ? CFSTR("Mini NAS Microphone")
                       : CFSTR("Mini NAS Mic Feed");
    break;
  case kAudioObjectPropertyManufacturer:
    str = CFSTR("Mini NAS");
    break;
  case kAudioObjectPropertyOwnedObjects:
    if (id == Plugin) {
      src = owned;
      size = sizeof(owned);
    } else if (device(id) && correctScope(id, scope)) {
      u = id + 2;
    } else
      size = 0;
    break;
  default:
    if (id == Plugin) {
      switch (sel) {
      case kAudioPlugInPropertyBundleID:
        str = CFSTR("dev.local.mininas.MiniMic");
        break;
      case kAudioPlugInPropertyDeviceList:
        src = owned;
        size = sizeof(owned);
        break;
      case kAudioPlugInPropertyTranslateUIDToDevice:
        if (out) {
          if (!qual || qsize != sizeof(CFStringRef))
            return kAudioHardwareBadPropertySizeError;
          CFStringRef uid = *(CFStringRef const *)qual;
          if (uid)
            u = CFEqual(uid, MIC_UID)    ? Mic
                : CFEqual(uid, FEED_UID) ? Feed
                                         : kAudioObjectUnknown;
        }
        break;
      case kAudioPlugInPropertyResourceBundle:
        str = CFSTR("");
        break;
      default:
        return kAudioHardwareUnknownPropertyError;
      }
    } else if (device(id)) {
      switch (sel) {
      case kAudioDevicePropertyDeviceUID:
      case kAudioDevicePropertyModelUID:
        str = input(id) ? MIC_UID : FEED_UID;
        break;
      case kAudioDevicePropertyTransportType:
        u = kAudioDeviceTransportTypeVirtual;
        break;
      case kAudioDevicePropertyClockDomain:
        u = 0;
        break;
      case kAudioDevicePropertyDeviceIsAlive:
        u = 1;
        break;
      case kAudioDevicePropertyDeviceIsRunning:
        u = atomic_load(&users[id - Mic]) != 0;
        break;
      case kAudioDevicePropertyDeviceCanBeDefaultDevice:
        u = id == Mic && scope == kAudioObjectPropertyScopeInput;
        break;
      case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
        u = 0;
        break;
      case kAudioDevicePropertyIsHidden:
        u = id == Feed;
        break;
      case kAudioDevicePropertyLatency:
        u = input(id) ? Delay : 0;
        break;
      case kAudioDevicePropertySafetyOffset:
        u = 0;
        break;
      case kAudioDevicePropertyStreams:
        if (correctScope(id, scope))
          u = id + 2;
        else
          size = 0;
        break;
      case kAudioObjectPropertyControlList:
        size = 0;
        break;
      case kAudioDevicePropertyNominalSampleRate:
        src = &hz;
        size = sizeof(hz);
        break;
      case kAudioDevicePropertyAvailableNominalSampleRates:
        src = &rates;
        size = sizeof(rates);
        break;
      case kAudioDevicePropertyZeroTimeStampPeriod:
        u = Period;
        break;
      case kAudioDevicePropertyClockAlgorithm:
        u = kAudioDeviceClockAlgorithmRaw;
        break;
      case kAudioDevicePropertyClockIsStable:
        u = 1;
        break;
      default:
        return kAudioHardwareUnknownPropertyError;
      }
    } else {
      switch (sel) {
      case kAudioStreamPropertyIsActive:
        u = atomic_load(&enabled[id - Record]);
        break;
      case kAudioStreamPropertyDirection:
        u = input(id);
        break;
      case kAudioStreamPropertyTerminalType:
        u = input(id) ? kAudioStreamTerminalTypeMicrophone
                      : kAudioStreamTerminalTypeLine;
        break;
      case kAudioStreamPropertyStartingChannel:
        u = 1;
        break;
      case kAudioStreamPropertyLatency:
        u = 0;
        break;
      case kAudioStreamPropertyVirtualFormat:
      case kAudioStreamPropertyPhysicalFormat:
        src = &format;
        size = sizeof(format);
        break;
      case kAudioStreamPropertyAvailableVirtualFormats:
      case kAudioStreamPropertyAvailablePhysicalFormats:
        src = &ranged;
        size = sizeof(ranged);
        break;
      default:
        return kAudioHardwareUnknownPropertyError;
      }
    }
  }
  if (str) {
    src = &str;
    size = sizeof(str);
  }
  if (out && size) {
    if (room < size) {
      if (src != owned)
        return kAudioHardwareBadPropertySizeError;
      size = room - room % sizeof(UInt32);
    }
    if (str)
      CFRetain(str);
    memcpy(out, src, size);
  }
  *written = size;
  return noErr;
}
static Boolean has(Driver d, UInt32 id, pid_t pid, const Address *a) {
  UInt32 n;
  return readValue(id, a, 0, NULL, 0, &n, NULL) == noErr;
}
static OSStatus writable(Driver d, UInt32 id, pid_t pid, const Address *a,
                         Boolean *value) {
  if (!has(d, id, pid, a))
    return kAudioHardwareUnknownPropertyError;
  *value = stream(id) && a->mSelector == kAudioStreamPropertyIsActive;
  return noErr;
}
static OSStatus sizeOf(Driver d, UInt32 id, pid_t pid, const Address *a,
                       UInt32 qs, const void *q, UInt32 *size) {
  return readValue(id, a, qs, q, 0, size, NULL);
}
static OSStatus get(Driver d, UInt32 id, pid_t pid, const Address *a, UInt32 qs,
                    const void *q, UInt32 size, UInt32 *written, void *out) {
  return readValue(id, a, qs, q, size, written, out);
}
static OSStatus set(Driver d, UInt32 id, pid_t pid, const Address *a, UInt32 qs,
                    const void *q, UInt32 size, const void *value) {
  if (!stream(id) || a->mSelector != kAudioStreamPropertyIsActive)
    return kAudioHardwareUnknownPropertyError;
  if (!value || size != sizeof(UInt32))
    return kAudioHardwareBadPropertySizeError;
  atomic_store(&enabled[id - Record], *(const UInt32 *)value != 0);
  return noErr;
}
static _Atomic uint64_t frames[Capacity];
static OSStatus start(Driver d, UInt32 id, UInt32 c) {
  if (!device(id))
    return kAudioHardwareBadDeviceError;
  if (id == Feed && !atomic_load(&users[1])) {
    for (size_t i = 0; i < Capacity; ++i)
      atomic_store_explicit(&frames[i], 0, memory_order_relaxed);
  }
  atomic_fetch_add(&users[id - Mic], 1);
  return noErr;
}
static OSStatus stop(Driver d, UInt32 id, UInt32 c) {
  if (!device(id))
    return kAudioHardwareBadDeviceError;
  unsigned n = atomic_load(&users[id - Mic]);
  while (n && !atomic_compare_exchange_weak(&users[id - Mic], &n, n - 1)) {
  }
  return noErr;
}
static OSStatus stamp(Driver d, UInt32 id, UInt32 c, Float64 *sample,
                      UInt64 *host, UInt64 *seed) {
  if (!device(id))
    return kAudioHardwareBadDeviceError;
  *sample =
      (uint64_t)((mach_absolute_time() - epoch) / (ticks * Period)) * Period;
  *host = epoch + (UInt64)(*sample * ticks);
  *seed = 1;
  return noErr;
}
static OSStatus will(Driver d, UInt32 id, UInt32 c, UInt32 op, Boolean *yes,
                     Boolean *inPlace) {
  *yes = (id == Mic && op == kAudioServerPlugInIOOperationReadInput) ||
         (id == Feed && op == kAudioServerPlugInIOOperationWriteMix);
  *inPlace = true;
  return noErr;
}
typedef const AudioServerPlugInIOCycleInfo *Cycle;
static OSStatus edge(Driver d, UInt32 id, UInt32 c, UInt32 op, UInt32 n,
                     Cycle cycle) {
  return noErr;
}

// The upper word is a frame tag. A missing or late write yields silence,
// never a previous trip around the ring. No locks or allocations on the IO
// thread.
_Static_assert(ATOMIC_LLONG_LOCK_FREE == 2, "64-bit atomic samples required");

static OSStatus io(Driver d, UInt32 id, UInt32 sid, UInt32 c, UInt32 op,
                   UInt32 n, Cycle cycle, void *main, void *aux) {
  if (!device(id) || sid != id + 2 || !main || !cycle)
    return kAudioHardwareIllegalOperationError;
  float *samples = main;
  if (id == Feed && op == kAudioServerPlugInIOOperationWriteMix) {
    if (!atomic_load(&enabled[1]))
      return noErr;
    int64_t t = (int64_t)cycle->mOutputTime.mSampleTime;
    for (UInt32 i = 0; i < n; i++) {
      UInt32 word;
      memcpy(&word, &samples[i], sizeof word);
      uint64_t frame = (uint64_t)(t + i);
      atomic_store_explicit(&frames[frame % Capacity], (frame << 32) | word,
                            memory_order_relaxed);
    }
  } else if (id == Mic && op == kAudioServerPlugInIOOperationReadInput) {
    bool live = atomic_load(&users[1]) && atomic_load(&enabled[0]) &&
                atomic_load(&enabled[1]);
    int64_t t = (int64_t)cycle->mInputTime.mSampleTime - Delay;
    for (UInt32 i = 0; i < n; i++) {
      uint64_t frame = (uint64_t)(t + i);
      uint64_t packed =
          atomic_load_explicit(&frames[frame % Capacity], memory_order_relaxed);
      UInt32 word =
          live && (UInt32)(packed >> 32) == (UInt32)frame ? (UInt32)packed : 0;
      memcpy(&samples[i], &word, sizeof word);
    }
  }
  return noErr;
}
static AudioServerPlugInDriverInterface api = {
    NULL,   query,  retain, release, initialize, create, destroy, client,
    client, change, change, has,     writable,   sizeOf, get,     set,
    start,  stop,   stamp,  will,    edge,       io,     edge};
