#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>

@interface BackgroundAudioModule : NSObject <RCTBridgeModule>
@property (nonatomic, strong, nullable) AVAudioPlayer *silentPlayer;
@property (nonatomic, assign) BOOL keepAliveDesired;
@end

@implementation BackgroundAudioModule

RCT_EXPORT_MODULE(BackgroundAudioModule)

- (instancetype)init
{
  self = [super init];
  if (self) {
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleInterruption:)
                                                 name:AVAudioSessionInterruptionNotification
                                               object:[AVAudioSession sharedInstance]];
  }
  return self;
}

- (void)dealloc
{
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

RCT_EXPORT_METHOD(activate)
{
  dispatch_async(dispatch_get_main_queue(), ^{
    self.keepAliveDesired = YES;
    [self startSilentPlayback];
  });
}

RCT_EXPORT_METHOD(deactivate)
{
  dispatch_async(dispatch_get_main_queue(), ^{
    self.keepAliveDesired = NO;
    [self.silentPlayer stop];
    self.silentPlayer = nil;
  });
}

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

#pragma mark - Private

// Playing audio (even silence) under the playback category is what keeps
// iOS from suspending the process while the app is in the background; the
// `audio` entry in UIBackgroundModes makes that background mode available.
// MixWithOthers keeps the silent loop from interrupting the user's music.
- (void)startSilentPlayback
{
  AVAudioSession *session = [AVAudioSession sharedInstance];
  NSError *error = nil;
  if (![session setCategory:AVAudioSessionCategoryPlayback
                withOptions:AVAudioSessionCategoryOptionMixWithOthers
                      error:&error]) {
    NSLog(@"[BackgroundAudioModule] setCategory failed: %@", error);
    return;
  }
  if (![session setActive:YES error:&error]) {
    NSLog(@"[BackgroundAudioModule] setActive failed: %@", error);
    return;
  }

  if (self.silentPlayer == nil) {
    NSURL *url = [[NSBundle mainBundle] URLForResource:@"silence" withExtension:@"wav"];
    if (url == nil) {
      NSLog(@"[BackgroundAudioModule] silence.wav not found in bundle");
      return;
    }
    AVAudioPlayer *player = [[AVAudioPlayer alloc] initWithContentsOfURL:url error:&error];
    if (player == nil) {
      NSLog(@"[BackgroundAudioModule] player init failed: %@", error);
      return;
    }
    player.numberOfLoops = -1; // loop forever
    player.volume = 0.0;
    self.silentPlayer = player;
  }

  if (!self.silentPlayer.isPlaying) {
    [self.silentPlayer play];
  }
}

- (void)handleInterruption:(NSNotification *)notification
{
  NSDictionary *info = notification.userInfo;
  AVAudioSessionInterruptionType type =
      (AVAudioSessionInterruptionType)[info[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
  if (type != AVAudioSessionInterruptionTypeEnded) {
    return;
  }
  AVAudioSessionInterruptionOptions options =
      (AVAudioSessionInterruptionOptions)[info[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue];
  if ((options & AVAudioSessionInterruptionOptionShouldResume) == 0) {
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    if (self.keepAliveDesired) {
      [self startSilentPlayback];
    }
  });
}

@end
