using System.Globalization;
using System.Windows.Data;

namespace BellTeam.App;

// XAML cannot take a StringFormat from a resource: the format text arrives as the ConverterParameter ({x:Static AppStrings...}), so it follows the language.
public sealed class FormatConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) => string.Format(CultureInfo.CurrentUICulture, (string)parameter!, value);
    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) => throw new NotSupportedException();
}
