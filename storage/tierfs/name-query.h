// Private fixed-size directory request. Positive return only means absent.
// Any other result tells the caller to use its normal name search.
#pragma once
#include <sys/ioctl.h>
#define TN_MISSING _IOW(0xB7, 0x41, char[256])
#define TN_ABSENT 0x544e
// For Samba component traversal only. Success writes one real directory
// name to the same buffer. Failure is NOT evidence of absence.
#define TN_DIRECTORY _IOWR(0xB7, 0x42, char[256])
#define TN_DIRECTORY_ALIAS 0x544f
// Read-only identity check used to select the lease on an alternate
// spelling. Does not change access, file identity or lock handling.
#define TN_FILE_ALIAS _IOW(0xB7, 0x43, char[256])
#define TN_FILE_MATCH 0x5450

// A modified SMB handle closed after losing all transports. Advisory only.
#define TN_UPLOAD_LOST _IOW(0xB7, 0x44, unsigned int)
