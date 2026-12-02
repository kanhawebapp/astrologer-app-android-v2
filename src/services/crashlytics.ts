import crashlytics from '@react-native-firebase/crashlytics';

export const initCrashlytics = () => {
  crashlytics().setCrashlyticsCollectionEnabled(true);
  const defaultHandler = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    crashlytics().recordError(error);
    if (defaultHandler) {
      defaultHandler(error, isFatal);
    }
  });
};

export const triggerTestCrash = () => {
  if (__DEV__) {
    crashlytics().crash();
  }
};
