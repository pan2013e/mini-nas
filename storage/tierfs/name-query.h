// Private fixed-size directory request. Positive return only means absent.
// Any other result tells the caller to use its normal name search.
#pragma once
#include <sys/ioctl.h>
#define TN_MISSING _IOW(0xB7, 0x41, char[256])
#define TN_ABSENT 0x544e
